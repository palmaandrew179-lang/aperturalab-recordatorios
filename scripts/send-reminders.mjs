import admin from 'firebase-admin';

const APP_URL = process.env.APP_URL || 'https://aperturalab-ajedrez.web.app/';
const FORCE_SEND = process.env.FORCE_SEND === '1';
const DRY_RUN = process.env.DRY_RUN === '1';
const WINDOW_MINUTES = Number(process.env.WINDOW_MINUTES || 90);

const WEEKDAY_EN_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalParts(date, timezone) {
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }

  const parts = formatter.formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    dayOfWeek: WEEKDAY_EN_MAP[get('weekday')] ?? date.getUTCDay(),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
  };
}

function initFirebaseAdmin() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('Falta la variable de entorno FIREBASE_SERVICE_ACCOUNT.');
  const serviceAccount = JSON.parse(raw);
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
  return { db: admin.firestore(), messaging: admin.messaging() };
}

async function main() {
  const { db, messaging } = initFirebaseAdmin();
  const now = new Date();
  const userRefs = await db.collection('users').listDocuments();
  console.log(`[AperturaLab Push] Revisando ${userRefs.length} usuario(s) a las ${now.toISOString()}...`);

  let sentUsers = 0;
  let sentDevices = 0;

  for (const userRef of userRefs) {
    const schedRef = userRef.collection('meta').doc('schedule');
    const schedSnap = await schedRef.get();
    if (!schedSnap.exists) {
      console.log(`[Skip] ${userRef.id}: sin documento meta/schedule guardado aún.`);
      continue;
    }

    const schedule = schedSnap.data();
    if (!schedule?.notificationsEnabled) {
      console.log(`[Skip] ${userRef.id}: notificationsEnabled=false`);
      continue;
    }

    const tokens = Array.isArray(schedule.fcmTokens)
      ? schedule.fcmTokens.filter((t) => typeof t === 'string' && t.length > 0)
      : [];
    if (tokens.length === 0) {
      console.log(`[Skip] ${userRef.id}: sin fcmTokens registrados.`);
      continue;
    }

    const local = getLocalParts(now, schedule.timezone);
    const days = Array.isArray(schedule.days) ? schedule.days : [];
    const localClock = `${String(local.hour).padStart(2, '0')}:${String(local.minute).padStart(2, '0')}`;

    if (!FORCE_SEND) {
      if (!days.includes(local.dayOfWeek)) {
        console.log(`[Skip] ${userRef.id}: día ${local.dayOfWeek} no está en [${days.join(',')}].`);
        continue;
      }
      if (schedule.lastNotifiedDate === local.dateKey) {
        console.log(`[Skip] ${userRef.id}: ya se notificó hoy (${local.dateKey}).`);
        continue;
      }

      const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(schedule.time || ''));
      if (!timeMatch) {
        console.log(`[Skip] ${userRef.id}: hora inválida "${schedule.time}".`);
        continue;
      }

      const targetMinutes = Number(timeMatch[1]) * 60 + Number(timeMatch[2]);
      const currentMinutes = local.hour * 60 + local.minute;
      const delta = currentMinutes - targetMinutes;
      if (delta < 0 || delta >= WINDOW_MINUTES) {
        console.log(
          `[Skip] ${userRef.id}: hora local ${localClock} (${schedule.timezone}), programada ${schedule.time} (delta=${delta} min).`
        );
        continue;
      }
    }

    const statsSnap = await userRef.collection('meta').doc('stats').get();
    const stats = statsSnap.exists ? statsSnap.data() : null;
    if (
      !FORCE_SEND &&
      stats &&
      stats.todayDate === local.dateKey &&
      Number(stats.todayReviews || 0) >= Math.max(1, Number(stats.dailyGoal || 20))
    ) {
      console.log(`[Skip] ${userRef.id}: meta diaria ya completada hoy.`);
      continue;
    }

    const [progSnap, repsSnap] = await Promise.all([
      userRef.collection('progress').get(),
      userRef.collection('repertoires').get(),
    ]);

    const repNameById = new Map();
    let activeRepName = '';
    let latestRepUpdated = -1;
    repsSnap.forEach((docSnap) => {
      const r = docSnap.data();
      const name = typeof r?.name === 'string' ? r.name.trim() : '';
      if (name) {
        repNameById.set(docSnap.id, name);
        const upd = Number(r?.updatedAt || 0);
        if (upd >= latestRepUpdated) {
          latestRepUpdated = upd;
          activeRepName = name;
        }
      }
    });

    let hasMistakesGate = false;
    let mistakesRepName = '';
    let pendingMistakesCount = 0;
    progSnap.forEach((docSnap) => {
      const p = docSnap.data();
      if (p?.gateState?.mistakesGateActive) {
        hasMistakesGate = true;
        mistakesRepName = repNameById.get(docSnap.id) || mistakesRepName;
      }
      if (p?.cards && typeof p.cards === 'object') {
        for (const card of Object.values(p.cards)) {
          if (card && card.needsFix === true) pendingMistakesCount++;
        }
      }
    });

    const streak = Number(stats?.currentStreak || 0);
    const dailyGoal = Math.max(5, Number(stats?.dailyGoal || 20));
    const repPrefix = activeRepName ? `${activeRepName} · ` : '';

    let title = `${repPrefix}Sesión de las ${schedule.time}`;
    let body = `Hoy toca sesión de aperturas (~${dailyGoal} jugadas). Domina una nueva línea.`;

    if (hasMistakesGate) {
      const targetName = mistakesRepName || activeRepName;
      title = targetName ? `Reforzar Fallos · ${targetName}` : 'Reforzar Fallos pendientes';
      body = `Corrige ${pendingMistakesCount || 'tus'} jugadas falladas en 3 min y desbloquea nuevas líneas.`;
    } else if (streak >= 2) {
      title = `${repPrefix}Racha de ${streak} días`;
      body = `Hoy toca sesión de aperturas (~${dailyGoal} jugadas). Mantén viva tu racha.`;
    }

    if (DRY_RUN) {
      console.log(`[DRY_RUN] Enviaría a ${userRef.id} (${tokens.length} disp.): ${title} — ${body}`);
      continue;
    }

    const response = await messaging.sendEachForMulticast({
      tokens,
      data: { title, body, url: APP_URL, tag: 'aperturalab-daily' },
      webpush: { headers: { Urgency: 'high' } },
    });

    const staleTokens = new Set();
    response.responses.forEach((res, idx) => {
      if (!res.success && res.error) {
        const code = res.error.code;
        console.log(`[Error FCM] ${userRef.id} disp #${idx}: ${code} — ${res.error.message}`);
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          staleTokens.add(tokens[idx]);
        }
      }
    });

    const cleanedTokens = tokens.filter((t) => !staleTokens.has(t));
    const updatePayload = { fcmTokens: cleanedTokens, updatedAt: Date.now() };
    if (!FORCE_SEND) updatePayload.lastNotifiedDate = local.dateKey;
    await schedRef.update(updatePayload);

    if (response.successCount > 0) {
      sentUsers++;
      sentDevices += response.successCount;
    }
    console.log(
      `[Enviado] ${userRef.id}: ${response.successCount}/${tokens.length} disp. (limpiados ${staleTokens.size} tokens viejos)`
    );
  }

  console.log(`[AperturaLab Push] Finalizado: ${sentUsers} usuario(s), ${sentDevices} dispositivo(s).`);
}

main().catch((err) => {
  console.error('[AperturaLab Push Error]', err);
  process.exit(1);
});
