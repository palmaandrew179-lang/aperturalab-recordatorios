import admin from 'firebase-admin';

const APP_URL = process.env.APP_URL || 'https://aperturalab-ajedrez.web.app/';
const FORCE_SEND = process.env.FORCE_SEND === '1';
const DRY_RUN = process.env.DRY_RUN === '1';
const WINDOW_MINUTES = Number(process.env.WINDOW_MINUTES || 25);

const WEEKDAY_EN_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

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
    if (!schedSnap.exists) continue;

    const schedule = schedSnap.data();
    if (!schedule?.notificationsEnabled) continue;

    const tokens = Array.isArray(schedule.fcmTokens)
      ? schedule.fcmTokens.filter((t) => typeof t === 'string' && t.length > 0)
      : [];
    if (tokens.length === 0) continue;

    const local = getLocalParts(now, schedule.timezone);
    const days = Array.isArray(schedule.days) ? schedule.days : [];

    if (!FORCE_SEND) {
      if (!days.includes(local.dayOfWeek)) continue;
      if (schedule.lastNotifiedDate === local.dateKey) continue;
      const timeMatch = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(schedule.time || ''));
      if (!timeMatch) continue;
      const delta = local.hour * 60 + local.minute - (Number(timeMatch[1]) * 60 + Number(timeMatch[2]));
      if (delta < 0 || delta >= WINDOW_MINUTES) continue;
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

    const progSnap = await userRef.collection('progress').get();
    let hasMistakesGate = false;
    progSnap.forEach((docSnap) => {
      if (docSnap.data()?.gateState?.mistakesGateActive) hasMistakesGate = true;
    });

    const streak = Number(stats?.currentStreak || 0);
    let title = 'AperturaLab — Hora de entrenar';
    let body = `Es tu sesión de las ${schedule.time}. Domina una nueva línea en tu repertorio.`;

    if (hasMistakesGate) {
      title = 'AperturaLab — Reforzar Fallos';
      body = 'Tienes fallos pendientes por limpiar. Resuélvelos en 3 min para desbloquear nuevas líneas.';
    } else if (streak >= 2) {
      title = `AperturaLab — Racha de ${streak} días`;
      body = `Tu sesión de las ${schedule.time} te espera. Mantén viva tu racha de aperturas.`;
    }

    if (DRY_RUN) {
      console.log(`[DRY_RUN] ${userRef.id}: ${title} — ${body}`);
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
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          staleTokens.add(tokens[idx]);
        }
      }
    });

    await schedRef.update({
      lastNotifiedDate: local.dateKey,
      fcmTokens: tokens.filter((t) => !staleTokens.has(t)),
      updatedAt: Date.now(),
    });

    if (response.successCount > 0) {
      sentUsers++;
      sentDevices += response.successCount;
    }
    console.log(`[Enviado] ${userRef.id}: ${response.successCount}/${tokens.length} disp.`);
  }

  console.log(`[AperturaLab Push] Finalizado: ${sentUsers} usuario(s), ${sentDevices} dispositivo(s).`);
}

main().catch((err) => {
  console.error('[AperturaLab Push Error]', err);
  process.exit(1);
});
