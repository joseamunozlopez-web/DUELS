require('dotenv').config();
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname)));

// =========================================================
// CLIENTE GEMINI EN SERVIDOR (API KEY EN .env)
// =========================================================
const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite'
];

async function callGeminiJSON(prompt, options = {}) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Falta GEMINI_API_KEY en el archivo .env');
  }

  let lastError = null;
  for (const model of GEMINI_MODELS) {
    const generationConfig = { responseMimeType: 'application/json' };
    // Los modelos 3.x flash-lite pueden rechazar temperature personalizado (HTTP 400)
    if (typeof options.temperature === 'number' && model.startsWith('gemini-2.')) {
      generationConfig.temperature = options.temperature;
    }
    if (typeof options.maxOutputTokens === 'number') {
      generationConfig.maxOutputTokens = options.maxOutputTokens;
    }

    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig
    };
    if (options.systemInstruction) {
      body.systemInstruction = { parts: [{ text: options.systemInstruction }] };
    }

    let res;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs || 8000)
      });
    } catch (fetchErr) {
      console.warn(`Gemini (${model}) timeout o error de red:`, fetchErr.message);
      lastError = new Error(fetchErr.name === 'TimeoutError' ? `Timeout en ${model}` : fetchErr.message);
      continue;
    }

    if (res.ok) {
      const data = await res.json();
      const raw = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}')
        .replace(/^```json\s*/i, '')
        .replace(/^```\s*/i, '')
        .replace(/```\s*$/i, '')
        .trim();
      return { parsed: JSON.parse(raw), model };
    }

    const errText = await res.text();
    let errDetail = `Error ${res.status}`;
    try {
      const errJson = JSON.parse(errText);
      if (errJson?.error?.message) errDetail = `${res.status}: ${errJson.error.message}`;
    } catch (_) {}
    console.warn(`Gemini (${model}) falló:`, res.status, errText);
    lastError = new Error(errDetail);

    // Solo probar siguiente modelo en fallos temporales o modelo no disponible
    if (![404, 429, 500, 503, 504].includes(res.status)) {
      throw lastError;
    }
  }
  throw lastError || new Error('Sin modelos Gemini disponibles');
}

function buildNarrationPrompt(matchData) {
  const script = matchData?.matchScript || [];
  const playersById = matchData?.playersById || {};
  const involvedIds = new Set();

  script.forEach((ev) => {
    const ctx = ev.context || {};
    [ev.actorId, ev.assistId, ev.shooterId, ctx.gkId, ctx.assistId, ctx.presserId, ctx.defenderId].forEach((id) => {
      if (id !== null && id !== undefined) involvedIds.add(String(id));
    });
    if (Array.isArray(ctx.chain)) {
      ctx.chain.forEach((c) => {
        if (c && c.id !== null && c.id !== undefined) involvedIds.add(String(c.id));
      });
    }
  });

  const jugadoresImplicados = {};
  involvedIds.forEach((id) => {
    if (playersById[id]) jugadoresImplicados[id] = playersById[id];
  });

  const equipos = {
    team1: {
      name: matchData?.stats?.team1?.name || 'Local',
      formation: matchData?.formations?.team1 || '',
      tacticText: matchData?.tacticsText?.team1 || '',
      tactics: matchData?.tacticsApplied?.team1 || {},
      ...(matchData?.ordersApplied?.team1 ? { orders: matchData.ordersApplied.team1 } : {})
    },
    team2: {
      name: matchData?.stats?.team2?.name || 'Visitante',
      formation: matchData?.formations?.team2 || '',
      tacticText: matchData?.tacticsText?.team2 || '',
      tactics: matchData?.tacticsApplied?.team2 || {},
      ...(matchData?.ordersApplied?.team2 ? { orders: matchData.ordersApplied.team2 } : {})
    }
  };

  const jugadas = script.map((ev, index) => {
    const ctx = ev.context || {};
    return {
      index,
      minute: ev.minute,
      type: ev.type,
      playType: ev.playType,
      team: ev.team,
      engineText: ev.engineText || ev.text,
      scoreBefore: `${ctx.scoreBefore1 ?? 0}-${ctx.scoreBefore2 ?? 0}`,
      scoreAfter: `${ev.score1 ?? 0}-${ev.score2 ?? 0}`,
      actorId: ev.actorId ?? null,
      actorName: ev.actorName ?? null,
      assistId: ev.assistId ?? ctx.assistId ?? null,
      assistName: ev.assistName ?? ctx.assistName ?? null,
      shooterId: ev.shooterId ?? null,
      shooterName: ev.shooterName ?? null,
      gkId: ctx.gkId ?? null,
      gkName: ctx.gkName ?? null,
      strikeDetail: ctx.strikeDetail ?? null,
      fatiguePct: ctx.fatiguePct ?? null,
      manDown: ctx.manDown ?? null,
      ...(Array.isArray(ctx.chain) ? { chain: ctx.chain } : {}),
      ...(ctx.presserName ? { presserName: ctx.presserName } : {}),
      ...(ctx.defenderName ? { defenderName: ctx.defenderName } : {}),
      ...(ctx.targetName ? { targetName: ctx.targetName } : {}),
      ...(ctx.penaltyPhase ? { penaltyPhase: ctx.penaltyPhase } : {}),
      ...(typeof ctx.foulerYellowsBefore === 'number' ? { foulerYellowsBefore: ctx.foulerYellowsBefore } : {})
    };
  });

  const systemInstruction = `Eres un legendario narrador de fútbol en español (estilo radio clásica apasionada, vibrante, culta y emocionante).
Vas a recibir los datos de un partido histórico ya simulado: tácticas de ambos entrenadores (texto libre + 7 diales entre 0 y 1), todos los stats y características de los futbolistas implicados, y la lista cronológica de jugadas generadas por el motor.

REGLAS OBLIGATORIAS:
1. FIDELIDAD TOTAL: Respeta exactamente el resultado de cada jugada ("engineText", "type", "playType", quién marca/asiste/para/recibe tarjeta, "scoreBefore" y "scoreAfter"). Nunca inventes goles extra ni cambies protagonistas.
2. STATS, PIERNA Y CARACTERÍSTICAS: Analiza los atributos ("rit", "tir", "pas", "reg", "def", "fis", "hea", "sta", "height", "foot", "outOfPosition", "fatiguePct") y las "substats" detalladas (como "fkAcc", "longShots", "shotPower", "composure", "attPosition", "agility", "jumping", "gkReflexes", "gkPositioning", etc.) de los futbolistas implicados en cada jugada.
   - Si "playType" es "FALTA_DIRECTA", nárralo como un lanzamiento de falta directa (teniendo en cuenta "fkAcc", "curve" y "shotPower" del lanzador y la estirada/colocación del portero).
   - Si "strikeDetail" indica "bodyPart": "Izquierda" o "Derecha", narra el remate con esa pierna.
   - Si "strikeDetail.isWeakFoot" es true, ¡destácalo con emoción! (ej.: "¡y con la pierna mala encima!", "¡con la menos hábil!").
   - Si "strikeDetail.ambidextrous" es true (o "foot" es "Ambas"), puedes elogiar que maneja ambas piernas con total naturalidad.
   - Si "strikeDetail.bodyPart" es "Cabeza", nárralo como cabezazo y ten en cuenta "height" y "hea" (épico/inesperado si es bajito o poco cabeceador; imponente si es un especialista aéreo).
   - Si "outOfPosition" es true (especialmente un jugador de campo haciendo de portero), menciónalo.
   - Si "fatiguePct" es alto (>= 8%), refleja el desgaste físico o la épica del tramo final.
3. CONOCIMIENTO HISTÓRICO: Usa lo que sabes de la vida real sobre cada futbolista (su estilo icónico, potencia de tiro, regate característico, reflejos, liderazgo, apodos) cuando encaje de forma natural con la jugada y sus stats (ej.: la potencia brutal de la zurda de Roberto Carlos, el recorte de Robben, la elegancia de Zidane, el olfato de Raúl, las paradas milagrosas de Casillas o Yashin).
4. TÁCTICAS Y ÓRDENES CONCRETAS: Conecta las jugadas con el plan de ambos entrenadores ("tacticText" y "tactics": possession, directness, width, crosses, press, defLine, aggression). Ej.: contragolpes matando una línea alta, centros castigando un bloque bajo, desgaste tras una presión feroz, o un autobús que por fin cede.
   - Si "tacticText" incluye órdenes específicas sobre jugadores, roles o movimientos (ej.: un delantero jugando de espaldas para abrir huecos a los extremos, caer a banda, marcajes concretos), úsalas para dar sentido táctico al desarrollo de la jugada (respetando siempre la regla 1 de FIDELIDAD TOTAL: sin inventar goles ni cambiar protagonistas).
   - DOSIFICACIÓN OBLIGATORIA: NO repitas ni menciones esas órdenes concretas en todas las jugadas. Incorpóralas de forma orgánica solo en unas pocas acciones clave (2 o 3 momentos del partido como máximo) donde realmente encajen con los protagonistas o el tipo de jugada.
5. CONTINUIDAD SIN SPOILERS: Puedes enlazar con lo que ya pasó ANTES en el partido (ej.: segunda amarilla, doblete, respuesta inmediata, revancha tras un paradón previo, empate o remontada según "scoreBefore" -> "scoreAfter"). PROHIBIDO hacer spoilers de jugadas futuras (en el min 15 no sabes cómo acabará el partido).
   - PENALTIS EN DOS PARTES: Cuando veas un evento con "type": "PENALTI" ("penaltyPhase": "AVISO"), narra únicamente la señalización de la pena máxima y la máxima tensión previa en el área ante el portero, SIN nombrar ni suponer qué jugador lanzará el penalti (el entrenador aún puede elegirlo) y SIN revelar si será gol, parada o fallo. En la jugada siguiente ("playType": "PENALTI", "penaltyPhase": "RESULTADO"), narra la carrera, el lanzamiento del tirador indicado y el desenlace exacto.
6. RITMO Y VARIEDAD: En español natural y emocionante. Sin emojis ni markdown. 2-4 frases potentes para GOL, ROJA y PARADON; 1-2 frases ágiles para OCASION, CORTE, AMARILLA y PENALTI (aviso). Evita repetir las mismas muletillas entre jugadas seguidas.
   - Si "playType" es "JUGADA_INDIVIDUAL", nárralo como una acción personal/slalom de un solo jugador sin asistente.
   - Si "playType" es "JUGADA_CORAL" y hay "chain", DEBES nombrar explícitamente en tu narración a TODOS los jugadores de "chain" en orden (ej. triangulación/pared entre todos ellos hasta el remate).
   - Si "playType" es "TIRO_LEJANO", destácalo como un disparo desde fuera del área.
   - Si "playType" es "ROBO_PRESION", DEBES nombrar a "presserName" robando arriba tras la presión y cómo conecta con el rematador (o con toda la "chain" si la hay).
   - Si "type" es "CORTE", narra la anticipación o entrada salvadora del defensor ("actorName") frenando a "targetName" antes del disparo.
7. FORMATO JSON ESTRICTO: Responde únicamente con {"narrations":[{"index":0,"text":"..."}]} incluyendo exactamente una entrada por cada jugada y manteniendo el mismo "index".`;

  const prompt = `Redacta la narración emocionante jugada a jugada para este partido. Ten en cuenta las órdenes específicas de "tacticText" solo en las jugadas clave donde encajen de forma natural, sin repetirlas en todas:\n${JSON.stringify({ equipos, jugadoresImplicados, jugadas })}`;
  return { prompt, systemInstruction };
}

// =========================================================
// PARÁMETROS DE CALIBRACIÓN DEL MOTOR DUELS
// Ajusta estos valores para afinar el equilibrio en tus pruebas.
// =========================================================
const CONFIG = {
  // Ritmo y número de jugadas de ataque por partido (separado de tarjetas)
  minPlays: 15,
  maxPlays: 19, // exclusivo -> 15..18 lances (incluyendo cortes defensivos sin tiro)
  tempoPressWeight: 1.4, // +jugadas si ambos presionan mucho
  tempoDirectWeight: 1.0, // +jugadas si ambos juegan muy directo
  tempoLowBlockPenalty: 1.5, // -jugadas si ambos se encierran en bloque bajo

  // Sensibilidad a la diferencia de nivel/stats (menor = más igualdad en diferencias pequeñas)
  attackShareDivisor: 52, // divisor en probTeam1 = 0.5 + (atkScore1 - atkScore2) / divisor
  attackShareMin: 0.24,
  attackShareMax: 0.76,
  goalDiffSlope: 0.010, // cuánto sube goalProb por cada +1 punto de attackPower - defendPower
  possessionDominanceThreshold: 8, // ±8% sobre 50% (42-58%) no regala ocasiones extra
  possessionDominanceSlope: 0.45, // diferencias grandes de posesión (>58% vs <42%) sí se traducen en ocasiones
  midfieldDefenseShare: 0.22, // peso del MCD/MC recuperador en la solidez defensiva del equipo
  noHoldingMidPenalty: 4.0, // penalización extra si el equipo juega sin ningún MCD/MC asignado

  // Probabilidades base de gol y parada según tipo de jugada
  baseGoalProb: {
    CENTRO: 0.21,
    BANDA: 0.21,
    CONTRA: 0.23,
    CENTRO_ALTO: 0.22,
    JUGADA_INDIVIDUAL: 0.22,
    JUGADA_CORAL: 0.25,
    TIRO_LEJANO: 0.14,
    ROBO_PRESION: 0.24,
    CORNER: 0.16,
    FALTA_DIRECTA: 0.14,
    PENALTI: 0.76
  },
  baseSaveProb: {
    CENTRO: 0.36,
    BANDA: 0.35,
    CONTRA: 0.35,
    CENTRO_ALTO: 0.33,
    JUGADA_INDIVIDUAL: 0.34,
    JUGADA_CORAL: 0.34,
    TIRO_LEJANO: 0.40,
    ROBO_PRESION: 0.34,
    CORNER: 0.32,
    FALTA_DIRECTA: 0.42,
    PENALTI: 0.16
  },
  corteBaseProb: 0.13, // probabilidad base de corte defensivo antes del tiro en jugada abierta
  goalProbMin: 0.06,
  goalProbMax: 0.68,
  saveProbMin: 0.14,
  saveProbMax: 0.52,

  // Disciplina (tarjetas evaluadas aparte para no quitar jugadas de gol)
  cardCheckMin: 0.04,
  cardCheckBase: 0.065,
  cardCheckAggWeight: 0.175,
  cardCheckMax: 0.28,
  directRedBase: 0.012,
  directRedAggWeight: 0.045,
  maxRedCardsPerTeam: 2,
  manDownPenaltyPerPlayer: 0.10, // -10% de fuerza por cada expulsado

  // Penaltis y faltas directas (dependen de la agresividad defensiva rival)
  penaltyBase: 0.016,
  penaltyAggWeight: 0.024, // 0.016 limpio, 0.028 neutro (~0.40/partido), 0.040 agresivo
  freeKickBase: 0.022,
  freeKickAggWeight: 0.022,

  // Córners
  cornerBase: 0.095,
  cornerCrossWeight: 0.08,
  cornerLowBlockBonus: 0.04, // encerrarse atrás concede más córners

  // Cansancio desde el minuto 60
  fatigueStartMin: 60,
  fatigueBaseDrop: 0.035,
  fatiguePressDrop: 0.135,
  fatigueFloor: 0.72,

  // Impacto táctico y piedra-papel-tijera
  pressEarlyMaxBonus: 4.0, // ventaja máxima antes del min 60 (escala con stamina y ritmo)
  pressLateMaxPenalty: 4.5, // desgaste/huecos desde el min 60 (más duro si baja STA)
  pressVsPossessionBonus: 2.8, // presionar alto incomoda la salida en corto
  highLineControlBonus: 2.0, // adelantar línea ayuda a recuperar/presionar
  highLineContraSpace: 23.0, // línea alta regala metros a la espalda en contras
  lowBlockCentralDefBonus: 5.5, // bloque bajo cierra muy bien por dentro (CENTRO)
  lowBlockBandDefBonus: 2.0, // cierra algo por banda rasa
  lowBlockAerialExposure: 2.8, // concede algo más de peligro en centros laterales
  lowBlockTerritoryPenalty: 2.0, // cede iniciativa territorial al rival
  aggressionDefBonus: 7.0, // (agg - 0.5) * 7 => ±3.5 puntos en defensa

  // Juego aéreo (altura + cabeceo)
  aerialHeightPivot: 170,
  aerialHeightScale: 0.90,
  aerialHeightMaxBonus: 25
};

// Lee sub-atributos (por si en el futuro añades "substats" de FUTBIN) o usa el stat base
function getStat(player, subKey, fallbackKey, defaultVal = 72) {
  if (player && player.substats && typeof player.substats[subKey] === 'number') {
    return player.substats[subKey];
  }
  if (player && typeof player[fallbackKey] === 'number') {
    return player[fallbackKey];
  }
  if (player && typeof player.ovr === 'number') {
    return player.ovr;
  }
  return defaultVal;
}

function rand(min, max) {
  return Math.random() * (max - min) + min;
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function avg(arr) {
  if (!arr.length) return 70;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

// Posición asignada en la pizarra (si no llega, usa su posición natural)
function getAssignedPos(player) {
  return (player?.assignedPos || player?.pos || 'MC').toUpperCase();
}

// Posición natural del jugador
function getNaturalPos(player) {
  return (player?.pos || 'MC').toUpperCase();
}

// Multiplicador de rendimiento según si el jugador está en su sitio o fuera de posición
function getPositionMultiplier(player) {
  const nat = getNaturalPos(player);
  const asg = getAssignedPos(player);

  if (nat === asg) return 1.0;
  if (Array.isArray(player?.altPos) && player.altPos.some((p) => String(p).toUpperCase() === asg)) {
    return 1.0;
  }

  // Caso extremo: portero de campo o jugador de campo de portero
  if (nat === 'POR' || asg === 'POR') return 0.35;

  const isDefense = (p) => ['DFC', 'LD', 'LI'].includes(p);
  const isMid = (p) => ['MCD', 'MC', 'MCO'].includes(p);
  const isAttack = (p) => ['EXT', 'DEL'].includes(p);

  // Posiciones afines (penalización mínima)
  const affinePairs = [
    ['LD', 'LI'],
    ['MCD', 'MC'],
    ['MC', 'MCO'],
    ['EXT', 'DEL'],
    ['MCO', 'EXT'],
    ['MCD', 'DFC']
  ];
  if (affinePairs.some(([a, b]) => (nat === a && asg === b) || (nat === b && asg === a))) {
    return 0.95;
  }

  // Misma línea pero distinto rol (ej. MCO de MCD o DFC de LD)
  if ((isDefense(nat) && isDefense(asg)) || (isMid(nat) && isMid(asg)) || (isAttack(nat) && isAttack(asg))) {
    return 0.90;
  }

  // Líneas opuestas: defensa de delantero o delantero de defensa
  if ((isDefense(nat) && isAttack(asg)) || (isAttack(nat) && isDefense(asg))) {
    return 0.70;
  }

  // Resto de cambios entre líneas contiguas (defensa ↔ medio o medio ↔ ataque)
  return 0.85;
}

// Normaliza el objeto tactics (cualquier dial que falte o venga fuera de rango se ajusta a 0..1 con default 0.5)
function normalizeTactics(raw = {}) {
  const toDial = (val) => {
    const n = Number(val);
    return Number.isFinite(n) ? clamp(n, 0, 1) : 0.5;
  };
  return {
    possession: toDial(raw.possession),
    directness: toDial(raw.directness),
    width: toDial(raw.width),
    crosses: toDial(raw.crosses),
    press: toDial(raw.press),
    defLine: toDial(raw.defLine),
    aggression: toDial(raw.aggression)
  };
}

// Normaliza y valida las órdenes individuales contra los jugadores reales de ambos equipos
function normalizeOrders(raw = {}, ownPlayers = [], oppPlayers = []) {
  const ownIds = new Set(ownPlayers.map((p) => String(p.id)));
  const oppIds = new Set(oppPlayers.map((p) => String(p.id)));
  const validPlayTypes = new Set(['ANY', 'CENTRO_ALTO', 'CONTRA', 'BANDA', 'CENTRO']);

  const targetAttackers = (Array.isArray(raw?.targetAttackers) ? raw.targetAttackers : [])
    .map((item) => {
      const id = typeof item === 'string' ? item : item?.id;
      const playType = typeof item === 'object' && validPlayTypes.has(item?.playType) ? item.playType : 'ANY';
      return id && ownIds.has(String(id)) ? { id: String(id), playType } : null;
    })
    .filter(Boolean)
    .slice(0, 2);

  const playmakers = (Array.isArray(raw?.playmakers) ? raw.playmakers : [])
    .map((id) => (id && ownIds.has(String(id)) ? String(id) : null))
    .filter(Boolean)
    .slice(0, 2);

  const manMarkings = (Array.isArray(raw?.manMarkings) ? raw.manMarkings : [])
    .map((m) => {
      const markerId = m?.markerId ? String(m.markerId) : null;
      const targetId = m?.targetId ? String(m.targetId) : null;
      return markerId && targetId && ownIds.has(markerId) && oppIds.has(targetId)
        ? { markerId, targetId }
        : null;
    })
    .filter(Boolean)
    .slice(0, 2);

  const sp = raw?.setPieceTakers || {};
  const pickOwn = (id) => (id && ownIds.has(String(id)) ? String(id) : null);

  return {
    targetAttackers,
    playmakers,
    manMarkings,
    longShotFocus: Boolean(raw?.longShotFocus),
    setPieceTakers: {
      penaltyId: pickOwn(sp.penaltyId),
      freeKickId: pickOwn(sp.freeKickId),
      cornerId: pickOwn(sp.cornerId)
    }
  };
}

function pickWeighted(items) {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  if (total <= 0) return items[0].player;
  let r = Math.random() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item.player;
  }
  return items[items.length - 1].player;
}

function getActivePlayers(players, sentOffIds) {
  return players.filter((p) => !sentOffIds.has(p.id));
}

// Elige al portero según la posición ASIGNADA en la pizarra (assignedPos === 'POR')
function getGK(players, sentOffIds) {
  const active = getActivePlayers(players, sentOffIds);
  return active.find((p) => getAssignedPos(p) === 'POR') || active[0] || players[0];
}

// Jugadores de campo según la posición ASIGNADA en la pizarra
function getOutfield(players, sentOffIds) {
  return getActivePlayers(players, sentOffIds).filter((p) => getAssignedPos(p) !== 'POR');
}

function getAerialRating(player) {
  const h = player.height || 180;
  const heightBonus = clamp(
    (h - CONFIG.aerialHeightPivot) * CONFIG.aerialHeightScale,
    0,
    CONFIG.aerialHeightMaxBonus
  );
  const hea = getStat(player, 'headingAccuracy', 'hea', getStat(player, 'jumping', 'fis', 75));
  const jmp = getStat(player, 'jumping', 'fis', hea);
  const str = getStat(player, 'strength', 'fis', 75);
  return hea * 0.56 + jmp * 0.24 + str * 0.10 + heightBonus;
}

// Penalización por cansancio tras 60 minutos jugados según resistencia (sta), entrada al campo y dial "press"
function getFatigueMultiplier(player, minute, pressDial, entryMinute = 0) {
  const playedMinutes = Math.max(0, minute - (Number(entryMinute) || 0));
  if (playedMinutes <= CONFIG.fatigueStartMin) return 1;
  const sta = getStat(player, 'stamina', 'sta', getStat(player, 'stamina', 'fis', 75));
  const progress = (playedMinutes - CONFIG.fatigueStartMin) / (90 - CONFIG.fatigueStartMin);
  const baseDrop = CONFIG.fatigueBaseDrop + pressDial * CONFIG.fatiguePressDrop;
  const staminaFactor = clamp((100 - sta) / 42, 0.22, 1.45);
  return clamp(1 - progress * baseDrop * staminaFactor, CONFIG.fatigueFloor, 1);
}

function getFatiguePct(player, minute, pressDial, entryMinute = 0) {
  if (!player) return 0;
  return Math.round((1 - getFatigueMultiplier(player, minute, pressDial, entryMinute)) * 100);
}

// Resumen completo del jugador para que el narrador conozca sus stats y rasgos reales
function serializePlayerForNarration(player, teamName) {
  if (!player) return null;
  const natPos = getNaturalPos(player);
  const asgPos = getAssignedPos(player);
  const altPos = Array.isArray(player.altPos) ? player.altPos : [];
  return {
    id: player.id,
    name: player.name,
    team: teamName,
    pos: natPos,
    altPos,
    assignedPos: asgPos,
    outOfPosition: natPos !== asgPos && !altPos.some((x) => String(x).toUpperCase() === asgPos),
    ovr: player.ovr,
    stats: {
      rit: player.rit,
      tir: player.tir,
      pas: player.pas,
      reg: player.reg,
      def: player.def,
      fis: player.fis,
      hea: player.hea,
      sta: player.sta
    },
    ...(player.substats ? { substats: player.substats } : {}),
    height: player.height || null,
    foot: player.foot || null,
    country: player.country || null,
    era: player.era || null,
    bio: player.bio || null
  };
}

// Determina de forma coherente con qué parte del cuerpo se remata (incluyendo pierna mala ocasional)
function pickStrikeDetail(shooter, playType) {
  if (playType === 'CORNER' || playType === 'CENTRO_ALTO') {
    return { bodyPart: 'Cabeza', isWeakFoot: false, ambidextrous: false };
  }
  const rawFoot = (shooter?.foot || '').trim().toLowerCase();
  if (!rawFoot) return null; // Si el jugador no trae dato de pierna, no inventamos una errónea

  if (rawFoot.startsWith('amb')) {
    return {
      bodyPart: Math.random() < 0.5 ? 'Derecha' : 'Izquierda',
      isWeakFoot: false,
      ambidextrous: true
    };
  }

  const isLeft = rawFoot.startsWith('izq');
  const preferred = isLeft ? 'Izquierda' : 'Derecha';
  const weak = isLeft ? 'Derecha' : 'Izquierda';
  const isWeakFoot = Math.random() < 0.14;
  return {
    bodyPart: isWeakFoot ? weak : preferred,
    isWeakFoot,
    ambidextrous: false
  };
}

// Evalúa la fuerza actual de un equipo aplicando sus 7 diales, expulsados y penalización por posición
function evaluateTeam(teamData, minute, sentOffIds, tactics, entryMinutes = {}) {
  const allPlayers = teamData.players || [];
  const active = getActivePlayers(allPlayers, sentOffIds);
  const outfield = getOutfield(allPlayers, sentOffIds);
  const gk = getGK(allPlayers, sentOffIds);
  const fatOf = (p) => getFatigueMultiplier(p, minute, tactics.press, entryMinutes[p.id] || 0);

  const missingCount = Math.max(0, allPlayers.length - active.length);
  const manDownPenalty = clamp(1 - missingCount * CONFIG.manDownPenaltyPerPlayer, 0.55, 1);

  const midPlayers = outfield.filter((p) => ['MCD', 'MC', 'MCO'].includes(getAssignedPos(p)));
  const holdingPlayers = outfield.filter((p) => ['MCD', 'MC'].includes(getAssignedPos(p)));
  const wingPlayers = outfield.filter((p) => ['EXT', 'LD', 'LI'].includes(getAssignedPos(p)));
  const defPlayers = outfield.filter((p) => ['DFC', 'LD', 'LI'].includes(getAssignedPos(p)));
  const cbPlayers = outfield.filter((p) => getAssignedPos(p) === 'DFC');
  const fwdPlayers = outfield.filter((p) => ['DEL', 'EXT'].includes(getAssignedPos(p)));
  const pressGroup = outfield.filter((p) => ['DEL', 'EXT', 'MCO', 'MC', 'MCD'].includes(getAssignedPos(p)));

  // Calidad de salida de balón atrás (pase corto/largo + control + compostura) para resistir presión rival
  const buildUpQuality = avg(
    ([...defPlayers, ...midPlayers].length ? [...defPlayers, ...midPlayers] : outfield).map(
      (p) =>
        (getStat(p, 'shortPassing', 'pas', 75) * 0.35 +
          getStat(p, 'ballControl', 'reg', 75) * 0.25 +
          getStat(p, 'composure', 'reg', 75) * 0.25 +
          getStat(p, 'longPassing', 'pas', 75) * 0.15) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );

  const midControl = avg(
    (midPlayers.length ? midPlayers : outfield).map(
      (p) =>
        (getStat(p, 'shortPassing', 'pas', 75) * 0.35 +
          getStat(p, 'vision', 'pas', 75) * 0.20 +
          getStat(p, 'ballControl', 'reg', 75) * 0.20 +
          getStat(p, 'composure', 'reg', 75) * 0.15 +
          getStat(p, 'dribbling', 'reg', 75) * 0.10) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );

  const control = (midControl * 0.82 + buildUpQuality * 0.18) * manDownPenalty;

  const wingThreat =
    avg(
      (wingPlayers.length ? wingPlayers : outfield).map(
        (p) =>
          (getStat(p, 'acceleration', 'rit', 75) * 0.25 +
            getStat(p, 'sprintSpeed', 'rit', 75) * 0.25 +
            getStat(p, 'dribbling', 'reg', 75) * 0.20 +
            getStat(p, 'agility', 'reg', 75) * 0.15 +
            getStat(p, 'crossing', 'pas', 75) * 0.15) *
          fatOf(p) *
          getPositionMultiplier(p)
      )
    ) * manDownPenalty;

  const crosserQuality = avg(
    (wingPlayers.length ? wingPlayers : outfield).map(
      (p) =>
        (getStat(p, 'crossing', 'pas', 75) * 0.70 + getStat(p, 'curve', 'pas', 75) * 0.30) *
        getPositionMultiplier(p)
    )
  );

  // Calidad física/aérea de los rematadores para valorar si conviene centrar
  const targetManAerial = Math.max(
    ...(fwdPlayers.length ? fwdPlayers : outfield).map((p) => getAerialRating(p) * getPositionMultiplier(p))
  );

  // Velocidad defensiva (útil para cubrir la espalda con línea alta)
  const defPace = avg(
    (cbPlayers.length ? cbPlayers : defPlayers.length ? defPlayers : outfield).map(
      (p) =>
        (getStat(p, 'sprintSpeed', 'rit', 75) * 0.65 + getStat(p, 'acceleration', 'rit', 75) * 0.35) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );

  // Capacidad física de presión (stamina + aceleración + agresividad + intercepciones)
  const pressQuality = avg(
    (pressGroup.length ? pressGroup : outfield).map((p) => {
      const sta = getStat(p, 'stamina', 'sta', getStat(p, 'stamina', 'fis', 75));
      const acc = getStat(p, 'acceleration', 'rit', 75);
      const agg = getStat(p, 'aggression', 'fis', 72);
      const intc = getStat(p, 'interceptions', 'def', 70);
      return (sta * 0.35 + acc * 0.25 + agg * 0.20 + intc * 0.20) * getPositionMultiplier(p);
    })
  );

  // Media de resistencia del grupo titular de campo (afecta al desgaste de presionar alto)
  const teamStamina = avg(
    outfield.map((p) => getStat(p, 'stamina', 'sta', getStat(p, 'stamina', 'fis', 75)))
  );

  const aggressionDefBonus = (tactics.aggression - 0.5) * CONFIG.aggressionDefBonus;
  const backLineDef = avg(
    (defPlayers.length ? defPlayers : outfield).map(
      (p) =>
        (getStat(p, 'defAwareness', 'def', 75) * 0.30 +
          getStat(p, 'standingTackle', 'def', 75) * 0.25 +
          getStat(p, 'interceptions', 'def', 75) * 0.25 +
          getStat(p, 'strength', 'fis', 75) * 0.20) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );
  const midDefSource = holdingPlayers.length ? holdingPlayers : midPlayers.length ? midPlayers : outfield;
  const midDefRaw = avg(
    midDefSource.map(
      (p) =>
        (getStat(p, 'interceptions', 'def', 75) * 0.35 +
          getStat(p, 'defAwareness', 'def', 75) * 0.30 +
          getStat(p, 'standingTackle', 'def', 75) * 0.25 +
          getStat(p, 'strength', 'fis', 75) * 0.10) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );
  const midDef = holdingPlayers.length ? midDefRaw : Math.max(0, midDefRaw - CONFIG.noHoldingMidPenalty);
  const defense =
    (backLineDef * (1 - CONFIG.midfieldDefenseShare) + midDef * CONFIG.midfieldDefenseShare + aggressionDefBonus) *
    manDownPenalty;

  const aerialDef =
    avg(
      (cbPlayers.length ? cbPlayers : defPlayers.length ? defPlayers : outfield).map(
        (p) => getAerialRating(p) * getPositionMultiplier(p)
      )
    ) * manDownPenalty;

  // Si en la portería hay un jugador de campo, su nivel de portero cae en picado (0.35)
  const gkPosMult = getNaturalPos(gk) === 'POR' ? 1.0 : 0.35;
  const gkSave =
    (getStat(gk, 'gkReflexes', 'ovr', 80) * 0.34 +
      getStat(gk, 'gkDiving', 'ovr', 80) * 0.26 +
      getStat(gk, 'gkPositioning', 'ovr', 80) * 0.22 +
      getStat(gk, 'gkHandling', 'ovr', 80) * 0.12 +
      getStat(gk, 'reactions', 'ovr', 80) * 0.06) *
    gkPosMult;
  const gkSpeed = getStat(gk, 'gkSpeed', 'rit', 55) * gkPosMult;

  return {
    allPlayers,
    outfield,
    gk,
    tactics,
    missingCount,
    control,
    wingThreat,
    crosserQuality,
    targetManAerial,
    defPace,
    pressQuality,
    buildUpQuality,
    teamStamina,
    defense,
    aerialDef,
    gkSave,
    gkSpeed
  };
}

function pickPlayType(attTac, defTac, attOrders = null) {
  const r = Math.random();

  // Los penaltis y faltas directas dependen de la agresividad defensiva del rival
  const penChance = CONFIG.penaltyBase + defTac.aggression * CONFIG.penaltyAggWeight;
  if (r < penChance) return 'PENALTI';

  const fkChance = CONFIG.freeKickBase + defTac.aggression * CONFIG.freeKickAggWeight;
  if (r < penChance + fkChance) return 'FALTA_DIRECTA';

  // Los córners aumentan si atacas por banda/centros o si el rival se encierra atrás
  const lowBlockFactor = clamp(0.5 - defTac.defLine, 0, 0.5) * 2;
  const cornerChance =
    CONFIG.cornerBase + attTac.crosses * CONFIG.cornerCrossWeight + lowBlockFactor * CONFIG.cornerLowBlockBonus;
  if (r < penChance + fkChance + cornerChance) return 'CORNER';

  const wDirect = 0.16 + attTac.directness * 0.85;
  const wWidth = 0.16 + attTac.width * 0.85;
  const wCenter = 0.20 + attTac.possession * 0.35;
  const wSolo = 0.22 + (1 - attTac.possession) * 0.18;
  const wCoral = 0.34 + attTac.possession * 0.65;
  const wLongShot = 0.18 + (attOrders?.longShotFocus ? 0.24 : 0) + lowBlockFactor * 0.18;
  const wPressSteal = 0.14 + Math.max(0, attTac.press - 0.3) * 0.55;
  const total = wDirect + wWidth + wCenter + wSolo + wCoral + wLongShot + wPressSteal;
  let pick = Math.random() * total;

  if ((pick -= wDirect) < 0) return 'CONTRA';
  if ((pick -= wWidth) < 0) return Math.random() < attTac.crosses ? 'CENTRO_ALTO' : 'BANDA';
  if ((pick -= wCenter) < 0) return 'CENTRO';
  if ((pick -= wSolo) < 0) return 'JUGADA_INDIVIDUAL';
  if ((pick -= wCoral) < 0) return 'JUGADA_CORAL';
  if ((pick -= wLongShot) < 0) return 'TIRO_LEJANO';
  return 'ROBO_PRESION';
}

function pickDefender(players, sentOffIds, orders = null) {
  const candidates = getOutfield(players, sentOffIds);
  const markers = new Set((orders?.manMarkings || []).map((m) => m.markerId));
  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    const posWeight = pos === 'DFC' ? 4.8 : pos === 'MCD' ? 3.8 : ['LD', 'LI'].includes(pos) ? 3.0 : pos === 'MC' ? 1.8 : 0.6;
    const defSkill =
      (getStat(p, 'interceptions', 'def', 72) * 0.38 +
        getStat(p, 'defAwareness', 'def', 72) * 0.34 +
        getStat(p, 'standingTackle', 'def', 72) * 0.28) *
      getPositionMultiplier(p);
    const markMult = markers.has(String(p.id)) ? 1.4 : 1.0;
    return { player: p, weight: Math.max(0.2, posWeight * (0.6 + (defSkill - 60) / 50) * markMult) };
  });
  return pickWeighted(weighted);
}

function pickPresser(players, shooter, sentOffIds) {
  const candidates = getOutfield(players, sentOffIds).filter((p) => p.id !== shooter.id);
  if (!candidates.length) return null;
  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    const posWeight = ['MCD', 'DEL', 'EXT'].includes(pos) ? 3.2 : ['MCO', 'MC'].includes(pos) ? 2.6 : 1.0;
    const pressSkill =
      getStat(p, 'interceptions', 'def', 70) * 0.35 +
      getStat(p, 'acceleration', 'rit', 75) * 0.35 +
      getStat(p, 'aggression', 'fis', 72) * 0.30;
    return { player: p, weight: Math.max(0.2, posWeight * (0.6 + (pressSkill - 60) / 50)) };
  });
  return pickWeighted(weighted);
}

function pickChainPassers(players, shooter, sentOffIds, orders = null) {
  const candidates = getOutfield(players, sentOffIds).filter((p) => p.id !== shooter.id);
  if (candidates.length < 2) return candidates;
  const playmakers = orders?.playmakers || [];
  const pickOne = (pool) => {
    const weighted = pool.map((p) => {
      const pos = getAssignedPos(p);
      const posWeight = ['MCO', 'MC', 'MCD'].includes(pos) ? 4.2 : ['EXT', 'LD', 'LI'].includes(pos) ? 2.5 : 1.0;
      const passSkill = getStat(p, 'shortPassing', 'pas', 75) * 0.55 + getStat(p, 'vision', 'pas', 75) * 0.45;
      const pmMult = playmakers.includes(String(p.id)) ? 1.65 : 1.0;
      return { player: p, weight: Math.max(0.2, (posWeight + (passSkill - 70) / 25) * pmMult) };
    });
    return pickWeighted(weighted);
  };
  const first = pickOne(candidates);
  const second = pickOne(candidates.filter((p) => p.id !== first.id));
  const pool3 = candidates.filter((p) => p.id !== first.id && p.id !== second.id);
  if (pool3.length && Math.random() < 0.40) {
    const third = pickOne(pool3);
    return [first, second, third];
  }
  return [first, second];
}

function pickShooter(players, playType, recentActors, sentOffIds, orders = null) {
  const candidates = getOutfield(players, sentOffIds);
  if (playType === 'PENALTI') {
    const penTaker = orders?.setPieceTakers?.penaltyId;
    const weighted = candidates.map((p) => {
      const pos = getAssignedPos(p);
      const base = pos === 'DEL' ? 6 : pos === 'MCO' ? 4 : pos === 'EXT' ? 3 : 1;
      const penStat = getStat(p, 'penalties', 'tir', 75) * 0.75 + getStat(p, 'composure', 'reg', 75) * 0.25;
      const orderMult = penTaker && String(p.id) === penTaker ? 3.5 : 1.0;
      return { player: p, weight: Math.max(0.5, base + (penStat - 70) / 10) * orderMult };
    });
    return pickWeighted(weighted);
  }

  if (playType === 'FALTA_DIRECTA') {
    const fkTaker = orders?.setPieceTakers?.freeKickId;
    const weighted = candidates.map((p) => {
      const fkSkill = getStat(p, 'fkAcc', 'pas', 70) * 0.75 + getStat(p, 'curve', 'pas', 70) * 0.25;
      const orderMult = fkTaker && String(p.id) === fkTaker ? 3.5 : 1.0;
      return { player: p, weight: Math.max(0.2, Math.pow(Math.max(1, fkSkill - 55) / 10, 2.2)) * orderMult };
    });
    return pickWeighted(weighted);
  }

  const targets = orders?.targetAttackers || [];
  const longShotFocus = Boolean(orders?.longShotFocus);

  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    let baseWeight = 1;

    if (playType === 'CORNER') {
      if (pos === 'DFC') baseWeight = 5.0;
      else if (pos === 'DEL') baseWeight = 5.5;
      else if (pos === 'EXT') baseWeight = 1.6;
      else if (pos === 'MCD') baseWeight = 2.0;
      else baseWeight = 0.8;
    } else if (playType === 'CENTRO_ALTO') {
      if (pos === 'DEL') baseWeight = 6.5;
      else if (pos === 'EXT') baseWeight = 2.4;
      else if (pos === 'MCO') baseWeight = 1.8;
      else baseWeight = 0.5;
    } else if (playType === 'JUGADA_INDIVIDUAL') {
      if (pos === 'EXT') baseWeight = 5.8;
      else if (pos === 'MCO') baseWeight = 4.6;
      else if (pos === 'DEL') baseWeight = 4.4;
      else if (['LD', 'LI'].includes(pos)) baseWeight = 1.6;
      else baseWeight = 0.8;
    } else if (playType === 'TIRO_LEJANO') {
      if (pos === 'MCO') baseWeight = 5.2;
      else if (pos === 'MCD') baseWeight = 3.2;
      else if (pos === 'DEL' || pos === 'EXT') baseWeight = 3.8;
      else if (['LD', 'LI'].includes(pos)) baseWeight = 1.8;
      else baseWeight = 0.6;
    } else if (playType === 'BANDA' || playType === 'CONTRA') {
      if (pos === 'DEL') baseWeight = 5.2;
      else if (pos === 'EXT') baseWeight = 4.8;
      else if (pos === 'MCO') baseWeight = 2.5;
      else baseWeight = 0.7;
    } else {
      if (pos === 'DEL') baseWeight = 6.0;
      else if (pos === 'EXT') baseWeight = 4.0;
      else if (pos === 'MCO') baseWeight = 4.0;
      else if (pos === 'MC') baseWeight = 1.5;
      else if (pos === 'MCD') baseWeight = 0.7;
      else baseWeight = 0.4;
    }

    const isAerial = playType === 'CORNER' || playType === 'CENTRO_ALTO';
    const isSolo = playType === 'JUGADA_INDIVIDUAL';
    const isLongShot = playType === 'TIRO_LEJANO';
    // En juego aéreo, los equipos buscan claramente a sus mejores cabeceadores / torres; en abierto, desmarque + definición
    const openPlayFinish = isSolo
      ? getStat(p, 'dribbling', 'reg', 75) * 0.45 + getStat(p, 'agility', 'reg', 75) * 0.30 + getStat(p, 'finishing', 'tir', 75) * 0.25
      : isLongShot
      ? getStat(p, 'longShots', 'tir', 75) * 0.55 + getStat(p, 'shotPower', 'tir', 75) * 0.45
      : getStat(p, 'attPosition', 'tir', 75) * 0.50 + getStat(p, 'finishing', 'tir', 75) * 0.50;
    const finishBonus = isAerial
      ? Math.max(-0.5, (getAerialRating(p) - 70) / 10)
      : (openPlayFinish - 70) / 28;

    const repeatCount = recentActors[p.id] || 0;
    const antiRepeat = Math.max(0.32, 1 - repeatCount * 0.25);

    let orderMult = 1.0;
    const tgt = targets.find((t) => t.id === String(p.id));
    if (tgt) {
      orderMult = tgt.playType === 'ANY' ? 1.60 : tgt.playType === playType ? 1.85 : 1.20;
    }
    if (longShotFocus && playType === 'CENTRO' && getStat(p, 'longShots', 'tir', 70) >= 82) {
      orderMult *= 1.35;
    }

    return {
      player: p,
      weight: Math.max(0.15, (baseWeight + finishBonus) * antiRepeat * orderMult)
    };
  });

  return pickWeighted(weighted);
}

function pickAssister(players, shooter, playType, sentOffIds, orders = null) {
  if (
    playType === 'PENALTI' ||
    playType === 'FALTA_DIRECTA' ||
    playType === 'JUGADA_INDIVIDUAL' ||
    playType === 'JUGADA_CORAL' ||
    playType === 'ROBO_PRESION'
  ) {
    return null;
  }

  const noAssistProb =
    playType === 'TIRO_LEJANO' ? 0.65 : playType === 'CENTRO' ? 0.35 : playType === 'CONTRA' ? 0.30 : 0.10;
  if (Math.random() < noAssistProb) return null;

  const candidates = getOutfield(players, sentOffIds).filter((p) => p.id !== shooter.id);
  if (!candidates.length) return null;

  const cornerTaker = orders?.setPieceTakers?.cornerId;
  const playmakers = orders?.playmakers || [];

  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    let w = 1;
    let passStat = getStat(p, 'vision', 'pas', 75);
    if (playType === 'CORNER') {
      w = ['EXT', 'MCO', 'MC', 'LD', 'LI'].includes(pos) ? 4.5 : 0.8;
      passStat = getStat(p, 'crossing', 'pas', 75) * 0.55 + getStat(p, 'curve', 'pas', 75) * 0.30 + getStat(p, 'vision', 'pas', 75) * 0.15;
    } else if (playType === 'BANDA' || playType === 'CENTRO_ALTO') {
      w = ['EXT', 'LD', 'LI'].includes(pos) ? 5.5 : 1.0;
      passStat = getStat(p, 'crossing', 'pas', 75) * 0.60 + getStat(p, 'curve', 'pas', 75) * 0.25 + getStat(p, 'vision', 'pas', 75) * 0.15;
    } else if (playType === 'CONTRA') {
      w = ['MCO', 'MC', 'EXT', 'MCD'].includes(pos) ? 4.0 : 1.0;
      passStat = getStat(p, 'longPassing', 'pas', 75) * 0.45 + getStat(p, 'vision', 'pas', 75) * 0.40 + getStat(p, 'shortPassing', 'pas', 75) * 0.15;
    } else {
      w = ['MCO', 'MC', 'EXT', 'MCD'].includes(pos) ? 4.0 : 1.0;
      passStat = getStat(p, 'vision', 'pas', 75) * 0.55 + getStat(p, 'shortPassing', 'pas', 75) * 0.30 + getStat(p, 'longPassing', 'pas', 75) * 0.15;
    }
    const passBonus = (passStat - 70) / 30;
    let orderMult = 1.0;
    if (playType === 'CORNER' && cornerTaker && String(p.id) === cornerTaker) {
      orderMult = 3.5;
    } else if (playmakers.includes(String(p.id))) {
      orderMult = 1.65;
    }
    return { player: p, weight: Math.max(0.2, (w + passBonus) * orderMult) };
  });

  return pickWeighted(weighted);
}

function pickFouler(players, sentOffIds, orders = null) {
  const candidates = getOutfield(players, sentOffIds);
  const markers = new Set((orders?.manMarkings || []).map((m) => m.markerId));
  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    const posWeight = ['DFC', 'MCD', 'LD', 'LI'].includes(pos) ? 3.5 : pos === 'MC' ? 2.2 : 1.0;
    const agg = getStat(p, 'aggression', 'fis', 70);
    const aggFactor = clamp(0.6 + (agg - 60) / 45, 0.45, 1.65);
    const markMult = markers.has(String(p.id)) ? 1.55 : 1.0;
    return { player: p, weight: posWeight * aggFactor * markMult };
  });
  return pickWeighted(weighted);
}

function computePressEffect(attEval, defEval, attTac, defTac, minute) {
  // Calidad relativa del press según la energía/ritmo/recuperación del equipo vs salida rival
  const qualityFactor = clamp(0.65 + (attEval.pressQuality - 76) / 35, 0.45, 1.35);
  const staminaPenalty = clamp((88 - attEval.teamStamina) / 26, 0, 1.15);

  let effect = 0;
  if (minute < CONFIG.fatigueStartMin) {
    effect = attTac.press * CONFIG.pressEarlyMaxBonus * qualityFactor;
    // La línea alta comprime el campo y potencia la presión
    effect += (attTac.defLine - 0.5) * CONFIG.highLineControlBonus * (0.4 + attTac.press * 0.6);
  } else {
    const lateProgress = (minute - CONFIG.fatigueStartMin) / (90 - CONFIG.fatigueStartMin);
    const drop = attTac.press * CONFIG.pressLateMaxPenalty * (0.45 + staminaPenalty) * (0.6 + lateProgress * 0.6);
    effect = attTac.press * (CONFIG.pressEarlyMaxBonus * 0.35) * qualityFactor - drop;
  }

  // Presionar alto incomoda más a un equipo empeñado en tocar en corto desde atrás
  const buildUpVulnerability = clamp((88 - defEval.buildUpQuality) / 25, -0.3, 1.0);
  effect += attTac.press * defTac.possession * CONFIG.pressVsPossessionBonus * (0.55 + buildUpVulnerability * 0.5);

  // Bloque bajo cede territorio e iniciativa
  const lowBlockGive = clamp(0.5 - attTac.defLine, 0, 0.5) * 2;
  effect -= lowBlockGive * CONFIG.lowBlockTerritoryPenalty;

  return effect;
}

app.post('/tacticas', async (req, res) => {
  try {
    const tactic1 = String(req.body?.tactic1 || 'Equilibrado').trim();
    const tactic2 = String(req.body?.tactic2 || 'Equilibrado').trim();
    const players1 = Array.isArray(req.body?.players1) ? req.body.players1 : [];
    const players2 = Array.isArray(req.body?.players2) ? req.body.players2 : [];

    const hasPlayers = players1.length > 0 && players2.length > 0;
    const playersBlock = hasPlayers
      ? `\nJugadores Equipo 1 (Local): ${JSON.stringify(players1)}\nJugadores Equipo 2 (Visitante): ${JSON.stringify(players2)}\nAdemás de los 7 diales, si la táctica menciona jugadores concretos o instrucciones específicas, rellena "orders1" y "orders2" usando sus "id" exactos (máx 2 por lista; si no hay órdenes individuales, déjalos vacíos/null):
- "targetAttackers": [{"id":"...","playType":"ANY"|"CENTRO_ALTO"|"CONTRA"|"BANDA"|"CENTRO"}] (ej. "busca a Gullit de cabeza" -> playType:"CENTRO_ALTO")
- "playmakers": ["..."] (jugadores por los que debe pasar el juego)
- "manMarkings": [{"markerId":"<id propio>","targetId":"<id rival>"}] (marcajes al hombre)
- "longShotFocus": true|false (si pide probar tiros lejanos)
- "setPieceTakers": {"penaltyId":null,"freeKickId":null,"cornerId":null}`
      : '';

    const schemaExample = hasPlayers
      ? `{"team1":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"team2":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"orders1":{"targetAttackers":[],"playmakers":[],"manMarkings":[],"longShotFocus":false,"setPieceTakers":{"penaltyId":null,"freeKickId":null,"cornerId":null}},"orders2":{"targetAttackers":[],"playmakers":[],"manMarkings":[],"longShotFocus":false,"setPieceTakers":{"penaltyId":null,"freeKickId":null,"cornerId":null}}}`
      : `{"team1":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"team2":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5}}`;

    const prompt = `Convierte estas dos tácticas de fútbol en un objeto JSON estricto con 7 diales numéricos entre 0 y 1 para cada equipo${hasPlayers ? ' y órdenes individuales si las hay' : ''}:
${schemaExample}
Táctica Equipo 1 (Local): "${tactic1}"
Táctica Equipo 2 (Visitante): "${tactic2}"${playersBlock}
Responde SOLO con el JSON sin markdown.`;

    const { parsed, model } = await callGeminiJSON(prompt, { maxOutputTokens: 1200 });
    return res.json({
      team1: normalizeTactics(parsed.team1),
      team2: normalizeTactics(parsed.team2),
      orders1: normalizeOrders(parsed.orders1, players1, players2),
      orders2: normalizeOrders(parsed.orders2, players2, players1),
      model
    });
  } catch (error) {
    console.error('Error en /tacticas:', error.message);
    return res.status(502).json({ error: error.message || 'No se pudieron traducir las tácticas con Gemini' });
  }
});

app.post('/narrar', async (req, res) => {
  try {
    const matchData = req.body;
    if (!matchData?.matchScript?.length) {
      return res.status(400).json({ error: 'Debes enviar matchScript para narrar el partido.' });
    }

    const { prompt, systemInstruction } = buildNarrationPrompt(matchData);
    const { parsed, model } = await callGeminiJSON(prompt, {
      systemInstruction,
      temperature: 0.85,
      maxOutputTokens: 8192
    });

    const list = Array.isArray(parsed?.narrations)
      ? parsed.narrations
      : (Array.isArray(parsed) ? parsed : []);

    const byIndex = new Map();
    list.forEach((item, fallbackIdx) => {
      if (typeof item === 'string' && item.trim()) {
        byIndex.set(fallbackIdx, item.trim());
      } else if (item && typeof item.text === 'string' && item.text.trim()) {
        const idx = Number.isInteger(item.index) ? item.index : fallbackIdx;
        byIndex.set(idx, item.text.trim());
      }
    });

    const narrations = matchData.matchScript.map((_, idx) => byIndex.get(idx) || null);
    const appliedCount = narrations.filter(Boolean).length;

    return res.json({
      narrations,
      appliedCount,
      total: matchData.matchScript.length,
      model
    });
  } catch (error) {
    console.error('Error en /narrar:', error.message);
    return res.status(502).json({ error: error.message || 'No se pudo generar la narración con Gemini' });
  }
});

// =========================================================
// MOTOR EN VIVO JUGADA A JUGADA + ÓRDENES TÁCTICAS EN LENGUAJE NATURAL
// =========================================================
const liveMatches = new Map();

const FORMATION_ROLES = {
  '4-3-3': ['POR', 'LI', 'DFC', 'DFC', 'LD', 'MCD', 'MCO', 'MCO', 'EXT', 'DEL', 'EXT'],
  '4-4-2': ['POR', 'LI', 'DFC', 'DFC', 'LD', 'EXT', 'MCD', 'MCO', 'EXT', 'DEL', 'DEL'],
  '4-5-1': ['POR', 'LI', 'DFC', 'DFC', 'LD', 'EXT', 'MCD', 'MCO', 'MCD', 'EXT', 'DEL'],
  '4-2-3-1': ['POR', 'LI', 'DFC', 'DFC', 'LD', 'MCD', 'MCD', 'EXT', 'MCO', 'EXT', 'DEL'],
  '3-5-2': ['POR', 'DFC', 'DFC', 'DFC', 'LI', 'MCD', 'MCO', 'MCO', 'LD', 'DEL', 'DEL'],
  '3-4-3': ['POR', 'DFC', 'DFC', 'DFC', 'LI', 'MCD', 'MCO', 'LD', 'EXT', 'DEL', 'EXT'],
  '5-3-2': ['POR', 'LI', 'DFC', 'DFC', 'DFC', 'LD', 'MCD', 'MCO', 'MCD', 'DEL', 'DEL'],
  '5-4-1': ['POR', 'LI', 'DFC', 'DFC', 'DFC', 'LD', 'EXT', 'MCD', 'MCO', 'EXT', 'DEL']
};

function buildMatchTimeline(tac1, tac2) {
  const avgPress = (tac1.press + tac2.press) / 2;
  const avgDirect = (tac1.directness + tac2.directness) / 2;
  const avgLowBlock = clamp(0.5 - tac1.defLine, 0, 0.5) + clamp(0.5 - tac2.defLine, 0, 0.5);
  const tempoShift =
    (avgPress - 0.5) * CONFIG.tempoPressWeight +
    (avgDirect - 0.5) * CONFIG.tempoDirectWeight -
    avgLowBlock * CONFIG.tempoLowBlockPenalty;

  const totalAttacks = Math.round(clamp(rand(CONFIG.minPlays, CONFIG.maxPlays) + tempoShift, 11, 20));
  const minutePool = [];
  const step = 88 / totalAttacks;
  for (let i = 0; i < totalAttacks; i++) {
    minutePool.push(Math.round(clamp(2 + i * step + rand(-2, 2), 1, 90)));
  }
  minutePool.sort((a, b) => a - b);

  const avgAggression = (tac1.aggression + tac2.aggression) / 2;
  const cardChance = clamp(
    CONFIG.cardCheckBase + avgAggression * CONFIG.cardCheckAggWeight,
    CONFIG.cardCheckMin,
    CONFIG.cardCheckMax
  );
  const timeline = minutePool.map((minute) => ({ minute, kind: 'ATTACK' }));

  for (let w = 0; w < 12; w++) {
    if (Math.random() < cardChance) {
      const min = Math.round(clamp(5 + w * 7 + rand(-3, 3), 2, 89));
      timeline.push({ minute: min, kind: 'CARD' });
    }
  }
  timeline.sort((a, b) => {
    if (a.minute !== b.minute) return a.minute - b.minute;
    return a.kind === 'CARD' ? -1 : 1;
  });
  return timeline;
}

function updateLivePossession(match) {
  const tac1 = match.team1.tactics;
  const tac2 = match.team2.tactics;
  const refMin = Math.max(30, match.minute || 30);
  const baseEval1 = evaluateTeam(match.team1, refMin, match.sentOff1, tac1, match.entryMinutes1);
  const baseEval2 = evaluateTeam(match.team2, refMin, match.sentOff2, tac2, match.entryMinutes2);
  const totalAtk = Math.max(1, match.attacks1 + match.attacks2);
  const atkShareDiff = (match.attacks1 / totalAtk - 0.5) * 20;
  const tacticPossBias =
    (tac1.possession - tac2.possession) * 15 -
    (tac1.directness - tac2.directness) * 7 +
    (tac1.defLine - tac2.defLine) * 5;
  const possDiff = (baseEval1.control - baseEval2.control) * 0.55 + tacticPossBias + atkShareDiff * 0.5;
  const possession1 = Math.round(clamp(50 + possDiff, 26, 74));
  match.stats.team1.possession = possession1;
  match.stats.team2.possession = 100 - possession1;
}

function serializeLiveState(match) {
  return {
    matchId: match.id,
    minute: match.minute,
    score1: match.score1,
    score2: match.score2,
    finished: match.finished,
    cursor: match.cursor,
    totalSlots: match.timeline.length,
    team1: {
      name: match.team1.name,
      formation: match.team1.formation,
      tactic: match.team1.tactic,
      tactics: match.team1.tactics,
      subsLeft: match.team1.subsLeft,
      players: match.team1.players,
      bench: match.team1.bench,
      sentOff: Array.from(match.sentOff1)
    },
    team2: {
      name: match.team2.name,
      formation: match.team2.formation,
      tactic: match.team2.tactic,
      tactics: match.team2.tactics,
      subsLeft: match.team2.subsLeft,
      players: match.team2.players,
      bench: match.team2.bench,
      sentOff: Array.from(match.sentOff2)
    },
    stats: match.stats,
    playersById: match.playersById,
    matchScript: match.matchScript
  };
}

function simulateLiveSlot(match) {
  const team1 = match.team1;
  const team2 = match.team2;
  const name1 = team1.name;
  const name2 = team2.name;
  const tac1 = team1.tactics;
  const tac2 = team2.tactics;
  const generated = [];

  // Si hay un penalti pendiente de lanzar (fase 2: RESULTADO)
  if (match.pendingPenalty) {
    const pen = match.pendingPenalty;
    match.pendingPenalty = null;
    const minute = pen.minute;
    const isTeam1Attacking = pen.isTeam1Attacking;
    const attTeam = isTeam1Attacking ? team1 : team2;
    const defTeam = isTeam1Attacking ? team2 : team1;
    const attTac = isTeam1Attacking ? tac1 : tac2;
    const defTac = isTeam1Attacking ? tac2 : tac1;
    const attSentOff = isTeam1Attacking ? match.sentOff1 : match.sentOff2;
    const attStats = isTeam1Attacking ? match.stats.team1 : match.stats.team2;
    const defStats = isTeam1Attacking ? match.stats.team2 : match.stats.team1;
    const attName = isTeam1Attacking ? name1 : name2;
    const defName = isTeam1Attacking ? name2 : name1;
    const recentActors = isTeam1Attacking ? match.recentActors1 : match.recentActors2;
    const attEntries = isTeam1Attacking ? match.entryMinutes1 : match.entryMinutes2;
    const defEntries = isTeam1Attacking ? match.entryMinutes2 : match.entryMinutes1;

    const defEval = evaluateTeam(defTeam, minute, isTeam1Attacking ? match.sentOff2 : match.sentOff1, defTac, defEntries);
    const chosen = pen.takerId
      ? attTeam.players.find((p) => String(p.id) === String(pen.takerId) && !attSentOff.has(p.id))
      : null;
    const shooter = chosen || pickShooter(attTeam.players, 'PENALTI', recentActors, attSentOff, attTeam.orders);
    const shooterPosMult = getPositionMultiplier(shooter);
    const penAttack =
      (getStat(shooter, 'penalties', 'tir', 75) * 0.65 +
        getStat(shooter, 'composure', 'reg', 75) * 0.25 +
        getStat(shooter, 'shotPower', 'tir', 75) * 0.10) *
      shooterPosMult;
    const penDiff = penAttack - defEval.gkSave;
    const goalProb = clamp(CONFIG.baseGoalProb.PENALTI + penDiff * 0.0055, 0.60, 0.94);
    const saveProb = clamp(CONFIG.baseSaveProb.PENALTI - penDiff * 0.0035, 0.05, 0.28);

    const outcome = Math.random();
    const scoreBefore1 = match.score1;
    const scoreBefore2 = match.score2;
    const gk = defEval.gk;
    const basePlayContext = {
      attackingTeam: attName,
      defendingTeam: defName,
      scoreBefore1,
      scoreBefore2,
      gkId: gk.id,
      gkName: gk.name,
      strikeDetail: pickStrikeDetail(shooter, 'PENALTI'),
      manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
      fatiguePct: {
        shooter: getFatiguePct(shooter, minute, attTac.press, attEntries[shooter.id] || 0),
        gk: getFatiguePct(gk, minute, defTac.press, defEntries[gk.id] || 0)
      },
      penaltyPhase: 'RESULTADO'
    };

    attStats.shots.total += 1;
    if (outcome < goalProb) {
      attStats.shots.on += 1;
      attStats.goals += 1;
      if (isTeam1Attacking) match.score1 += 1;
      else match.score2 += 1;
      recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;
      generated.push({
        minute,
        type: 'GOL',
        playType: 'PENALTI',
        team: attName,
        actorId: shooter.id,
        actorName: shooter.name,
        assistId: null,
        assistName: null,
        score1: match.score1,
        score2: match.score2,
        text: `¡GOOOL de penalti de ${shooter.name} para ${attName}!`,
        context: basePlayContext
      });
    } else if (outcome < goalProb + saveProb) {
      attStats.shots.on += 1;
      defStats.saves += 1;
      recentActors[gk.id] = (recentActors[gk.id] || 0) + 0.5;
      generated.push({
        minute,
        type: 'PARADON',
        playType: 'PENALTI',
        team: defName,
        actorId: gk.id,
        actorName: gk.name,
        shooterId: shooter.id,
        shooterName: shooter.name,
        score1: match.score1,
        score2: match.score2,
        text: `¡PARADÓN de ${gk.name}! Le detiene el penalti a ${shooter.name}.`,
        context: basePlayContext
      });
    } else {
      attStats.shots.off += 1;
      recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;
      generated.push({
        minute,
        type: 'OCASION',
        playType: 'PENALTI',
        team: attName,
        actorId: shooter.id,
        actorName: shooter.name,
        assistId: null,
        assistName: null,
        score1: match.score1,
        score2: match.score2,
        text: `¡FUERA! ${shooter.name} falla el penalti para ${attName}.`,
        context: basePlayContext
      });
    }

    generated.forEach((ev) => {
      ev.engineText = ev.text;
      match.matchScript.push(ev);
    });
    updateLivePossession(match);
    if (match.cursor >= match.timeline.length) {
      match.finished = true;
    }
    return generated;
  }

  const slot = match.timeline[match.cursor];
  match.cursor += 1;
  if (!slot) return [];

  const minute = Math.max(match.minute, slot.minute);
  match.minute = minute;

  const ev1 = evaluateTeam(team1, minute, match.sentOff1, tac1, match.entryMinutes1);
  const ev2 = evaluateTeam(team2, minute, match.sentOff2, tac2, match.entryMinutes2);

  if (slot.kind === 'CARD') {
    const probTeam1Card = clamp(0.5 + (tac1.aggression - tac2.aggression) * 0.42, 0.16, 0.84);
    const isTeam1Card = Math.random() < probTeam1Card;
    const cardTeam = isTeam1Card ? team1 : team2;
    const cardName = isTeam1Card ? name1 : name2;
    const oppName = isTeam1Card ? name2 : name1;
    const cardStats = isTeam1Card ? match.stats.team1 : match.stats.team2;
    const cardSentOff = isTeam1Card ? match.sentOff1 : match.sentOff2;
    const cardTac = isTeam1Card ? tac1 : tac2;
    const cardEntries = isTeam1Card ? match.entryMinutes1 : match.entryMinutes2;

    const fouler = pickFouler(cardTeam.players, cardSentOff, cardTeam.orders);
    const yellowsBefore = match.yellowCards[fouler.id] || 0;
    const alreadyYellow = yellowsBefore >= 1;
    const directRedChance = CONFIG.directRedBase + cardTac.aggression * CONFIG.directRedAggWeight;
    const isDirectRed = Math.random() < directRedChance && cardSentOff.size < CONFIG.maxRedCardsPerTeam;
    const scoreBefore1 = match.score1;
    const scoreBefore2 = match.score2;

    if ((alreadyYellow || isDirectRed) && cardSentOff.size < CONFIG.maxRedCardsPerTeam) {
      cardSentOff.add(fouler.id);
      cardStats.redCards += 1;
      cardStats.fouls += 1;
      generated.push({
        minute,
        type: 'ROJA',
        playType: isDirectRed ? 'ROJA_DIRECTA' : 'DOBLE_AMARILLA',
        team: cardName,
        actorId: fouler.id,
        actorName: fouler.name,
        score1: match.score1,
        score2: match.score2,
        text: isDirectRed
          ? `¡Tarjeta ROJA directa para ${fouler.name}! ${cardName} se queda con uno menos.`
          : `¡Segunda amarilla y expulsión para ${fouler.name}! ${cardName} jugará con uno menos.`,
        context: {
          cardTeam: cardName,
          opponentTeam: oppName,
          scoreBefore1,
          scoreBefore2,
          foulerYellowsBefore: yellowsBefore,
          manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
          fatiguePct: { actor: getFatiguePct(fouler, minute, cardTac.press, cardEntries[fouler.id] || 0) }
        }
      });
    } else {
      match.yellowCards[fouler.id] = yellowsBefore + 1;
      cardStats.yellowCards += 1;
      cardStats.fouls += 1;
      generated.push({
        minute,
        type: 'AMARILLA',
        playType: 'FALTA',
        team: cardName,
        actorId: fouler.id,
        actorName: fouler.name,
        score1: match.score1,
        score2: match.score2,
        text: `Tarjeta amarilla para ${fouler.name} (${cardName}) tras una falta.`,
        context: {
          cardTeam: cardName,
          opponentTeam: oppName,
          scoreBefore1,
          scoreBefore2,
          foulerYellowsBefore: yellowsBefore,
          manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
          fatiguePct: { actor: getFatiguePct(fouler, minute, cardTac.press, cardEntries[fouler.id] || 0) }
        }
      });
    }
  } else {
    const pressEffect1 = computePressEffect(ev1, ev2, tac1, tac2, minute);
    const pressEffect2 = computePressEffect(ev2, ev1, tac2, tac1, minute);
    const widthBlend1 = 0.25 + tac1.width * 0.40;
    const widthBlend2 = 0.25 + tac2.width * 0.40;
    const possAttackBonus1 = (tac1.possession - 0.5) * 1.5 * clamp((ev1.control - 75) / 18, 0.2, 1.3);
    const possAttackBonus2 = (tac2.possession - 0.5) * 1.5 * clamp((ev2.control - 75) / 18, 0.2, 1.3);

    // Diferencias moderadas de posesión no regalan ocasiones, pero brechas muy grandes sí pesan en el dominio
    const expectedPossDiff =
      (ev1.control - ev2.control) * 0.55 +
      (tac1.possession - tac2.possession) * 15 -
      (tac1.directness - tac2.directness) * 7 +
      (tac1.defLine - tac2.defLine) * 5;
    const possDominance =
      Math.max(0, Math.abs(expectedPossDiff) - CONFIG.possessionDominanceThreshold) *
      CONFIG.possessionDominanceSlope *
      Math.sign(expectedPossDiff);

    const atkScore1 = ev1.control * (1 - widthBlend1) + ev1.wingThreat * widthBlend1 + pressEffect1 + possAttackBonus1 + possDominance;
    const atkScore2 = ev2.control * (1 - widthBlend2) + ev2.wingThreat * widthBlend2 + pressEffect2 + possAttackBonus2;

    const probTeam1 = clamp(
      0.5 + (atkScore1 - atkScore2) / CONFIG.attackShareDivisor,
      CONFIG.attackShareMin,
      CONFIG.attackShareMax
    );
    const isTeam1Attacking = Math.random() < probTeam1;

    if (isTeam1Attacking) match.attacks1 += 1;
    else match.attacks2 += 1;

    const attTeam = isTeam1Attacking ? team1 : team2;
    const defTeam = isTeam1Attacking ? team2 : team1;
    const attEval = isTeam1Attacking ? ev1 : ev2;
    const defEval = isTeam1Attacking ? ev2 : ev1;
    const attTac = isTeam1Attacking ? tac1 : tac2;
    const defTac = isTeam1Attacking ? tac2 : tac1;
    const attSentOff = isTeam1Attacking ? match.sentOff1 : match.sentOff2;
    const defSentOff = isTeam1Attacking ? match.sentOff2 : match.sentOff1;
    const attStats = isTeam1Attacking ? match.stats.team1 : match.stats.team2;
    const defStats = isTeam1Attacking ? match.stats.team2 : match.stats.team1;
    const attName = isTeam1Attacking ? name1 : name2;
    const defName = isTeam1Attacking ? name2 : name1;
    const recentActors = isTeam1Attacking ? match.recentActors1 : match.recentActors2;
    const attEntries = isTeam1Attacking ? match.entryMinutes1 : match.entryMinutes2;
    const defEntries = isTeam1Attacking ? match.entryMinutes2 : match.entryMinutes1;

    const playType = pickPlayType(attTac, defTac, attTeam.orders);
    if (playType === 'PENALTI') {
      const gk = defEval.gk;
      match.pendingPenalty = {
        minute,
        isTeam1Attacking,
        takerId: null
      };
      const penAviso = {
        minute,
        type: 'PENALTI',
        playType: 'PENALTI',
        team: attName,
        actorId: null,
        actorName: null,
        score1: match.score1,
        score2: match.score2,
        text: `¡PENALTI a favor de ${attName}! El árbitro señala los once metros frente a ${gk.name}.`,
        context: {
          attackingTeam: attName,
          defendingTeam: defName,
          scoreBefore1: match.score1,
          scoreBefore2: match.score2,
          gkId: gk.id,
          gkName: gk.name,
          manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
          penaltyPhase: 'AVISO'
        }
      };
      penAviso.engineText = penAviso.text;
      match.matchScript.push(penAviso);
      updateLivePossession(match);
      return [penAviso];
    }

    if (playType === 'CORNER') attStats.corners += 1;

    const shooter = pickShooter(attTeam.players, playType, recentActors, attSentOff, attTeam.orders);
    const chainPassers =
      playType === 'JUGADA_CORAL' ? pickChainPassers(attTeam.players, shooter, attSentOff, attTeam.orders) : [];
    const presser = playType === 'ROBO_PRESION' ? pickPresser(attTeam.players, shooter, attSentOff) : null;
    let assister = null;
    if (playType === 'JUGADA_CORAL') {
      assister = chainPassers[chainPassers.length - 1] || null;
    } else if (playType === 'ROBO_PRESION') {
      if (presser && Math.random() < 0.65) {
        const extraPasser = pickAssister(
          attTeam.players.filter((p) => p.id !== presser.id),
          shooter,
          'CENTRO',
          attSentOff,
          attTeam.orders
        );
        if (extraPasser) {
          chainPassers.push(presser, extraPasser);
          assister = extraPasser;
        } else {
          assister = presser;
        }
      } else {
        assister = presser;
      }
    } else {
      assister = pickAssister(attTeam.players, shooter, playType, attSentOff, attTeam.orders);
    }
    const fatigue = getFatigueMultiplier(shooter, minute, attTac.press, attEntries[shooter.id] || 0);
    const shooterPosMult = getPositionMultiplier(shooter);

    let goalProb = CONFIG.baseGoalProb[playType] ?? 0.21;
    let saveProb = CONFIG.baseSaveProb[playType] ?? 0.35;
    let attackPower = 0;
    let defendPower = 0;

    if (playType === 'FALTA_DIRECTA') {
      const fkAttack =
        (getStat(shooter, 'fkAcc', 'pas', 75) * 0.55 +
          getStat(shooter, 'curve', 'pas', 75) * 0.25 +
          getStat(shooter, 'shotPower', 'tir', 75) * 0.20) *
        fatigue *
        shooterPosMult;
      const fkDiff = fkAttack - defEval.gkSave;
      goalProb = clamp(CONFIG.baseGoalProb.FALTA_DIRECTA + fkDiff * 0.007, 0.04, 0.34);
      saveProb = clamp(CONFIG.baseSaveProb.FALTA_DIRECTA - fkDiff * 0.003, 0.22, 0.55);
    } else {
      const lowBlockDef = clamp(0.5 - defTac.defLine, 0, 0.5) * 2;
      const highLineDef = clamp(defTac.defLine - 0.5, 0, 0.5) * 2;
      const latePressure = minute >= 75 ? (getStat(shooter, 'composure', 'reg', 75) - 75) * 0.08 : 0;

      if (playType === 'CORNER' || playType === 'CENTRO_ALTO') {
        const crossQualityBonus = (attEval.crosserQuality - 82) * 0.30;
        const aerialExposureBonus = lowBlockDef * CONFIG.lowBlockAerialExposure;
        const cornerBonus = playType === 'CENTRO_ALTO' ? 3.5 : 0;
        const volleyTouch =
          playType === 'CENTRO_ALTO' ? (getStat(shooter, 'volleys', 'tir', 75) - 75) * 0.14 : 0;
        attackPower =
          getAerialRating(shooter) * fatigue * shooterPosMult +
          crossQualityBonus +
          aerialExposureBonus +
          cornerBonus +
          volleyTouch +
          latePressure;
        defendPower = defEval.aerialDef * 0.60 + defEval.gkSave * 0.40;
      } else if (playType === 'CONTRA') {
        const paceMitigation = clamp((defEval.defPace - 78) * 0.28, -2, 6);
        const assistLongBonus = assister
          ? (getStat(assister, 'longPassing', 'pas', 75) - 78) * 0.14
          : 0;
        const gkRushMitigation = (defEval.gkSpeed - 55) * 0.08;
        const spaceBonus =
          (defTac.defLine - 0.5) * CONFIG.highLineContraSpace +
          defTac.press * 3.5 +
          (attTac.directness - 0.5) * 4.0 -
          highLineDef * paceMitigation;
        attackPower =
          (getStat(shooter, 'sprintSpeed', 'rit', 75) * 0.32 +
            getStat(shooter, 'acceleration', 'rit', 75) * 0.20 +
            getStat(shooter, 'finishing', 'tir', 75) * 0.28 +
            getStat(shooter, 'composure', 'reg', 75) * 0.12 +
            getStat(shooter, 'reactions', 'reg', 75) * 0.08) *
            fatigue *
            shooterPosMult +
          spaceBonus +
          assistLongBonus +
          latePressure;
        defendPower = defEval.defense * 0.44 + defEval.gkSave * 0.56 + gkRushMitigation;
      } else if (playType === 'BANDA') {
        const widthSynergy = (attTac.width - 0.5) * 3.5;
        const assistCrossBonus = assister
          ? (getStat(assister, 'crossing', 'pas', 75) - 78) * 0.14
          : 0;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * 0.40 +
            getStat(shooter, 'dribbling', 'reg', 75) * 0.18 +
            getStat(shooter, 'acceleration', 'rit', 75) * 0.16 +
            getStat(shooter, 'agility', 'reg', 75) * 0.14 +
            getStat(shooter, 'balance', 'reg', 75) * 0.12) *
            fatigue *
            shooterPosMult +
          widthSynergy +
          assistCrossBonus +
          latePressure;
        defendPower = defEval.defense * 0.50 + defEval.gkSave * 0.50 + lowBlockDef * CONFIG.lowBlockBandDefBonus;
      } else if (playType === 'JUGADA_INDIVIDUAL') {
        attackPower =
          (getStat(shooter, 'dribbling', 'reg', 75) * 0.34 +
            getStat(shooter, 'agility', 'reg', 75) * 0.22 +
            getStat(shooter, 'finishing', 'tir', 75) * 0.24 +
            getStat(shooter, 'acceleration', 'rit', 75) * 0.20) *
            fatigue *
            shooterPosMult +
          latePressure;
        defendPower = defEval.defense * 0.52 + defEval.gkSave * 0.48 + lowBlockDef * 2.5;
      } else if (playType === 'JUGADA_CORAL') {
        const chainQuality = chainPassers.length
          ? avg(chainPassers.map((p) => (getStat(p, 'shortPassing', 'pas', 75) + getStat(p, 'vision', 'pas', 75)) / 2))
          : 78;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * 0.42 +
            getStat(shooter, 'attPosition', 'tir', 75) * 0.24 +
            getStat(shooter, 'composure', 'reg', 75) * 0.20 +
            getStat(shooter, 'ballControl', 'reg', 75) * 0.14) *
            fatigue *
            shooterPosMult +
          (chainQuality - 80) * 0.22 +
          (attTac.possession - 0.5) * 3.0 +
          latePressure;
        defendPower = defEval.defense * 0.48 + defEval.gkSave * 0.52 + lowBlockDef * (CONFIG.lowBlockCentralDefBonus * 0.85);
      } else if (playType === 'TIRO_LEJANO') {
        attackPower =
          (getStat(shooter, 'longShots', 'tir', 75) * 0.48 +
            getStat(shooter, 'shotPower', 'tir', 75) * 0.34 +
            getStat(shooter, 'curve', 'pas', 75) * 0.18) *
            fatigue *
            shooterPosMult +
          latePressure;
        defendPower = defEval.defense * 0.35 + defEval.gkSave * 0.65;
      } else if (playType === 'ROBO_PRESION') {
        const pressBonus = presser ? (getStat(presser, 'interceptions', 'def', 75) - 75) * 0.15 : 0;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * 0.42 +
            getStat(shooter, 'reactions', 'reg', 75) * 0.24 +
            getStat(shooter, 'composure', 'reg', 75) * 0.18 +
            getStat(shooter, 'acceleration', 'rit', 75) * 0.16) *
            fatigue *
            shooterPosMult +
          pressBonus +
          (attTac.press - 0.5) * 4.0 +
          latePressure;
        defendPower = defEval.defense * 0.42 + defEval.gkSave * 0.58;
      } else {
        const assocBonus = (attTac.possession - 0.5) * 2.5;
        const lsFocusBonus = attTeam.orders?.longShotFocus ? 0.08 : 0;
        const longShotWeight = 0.10 + lowBlockDef * 0.12 + lsFocusBonus;
        const finishWeight = 0.42 - lowBlockDef * 0.06 - lsFocusBonus * 0.5;
        const controlWeight = 0.15 - lowBlockDef * 0.03 - lsFocusBonus * 0.5;
        const posWeight = 0.15 - lowBlockDef * 0.03;
        const compWeight = 0.18;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * finishWeight +
            getStat(shooter, 'composure', 'reg', 75) * compWeight +
            getStat(shooter, 'attPosition', 'tir', 75) * posWeight +
            getStat(shooter, 'ballControl', 'reg', 75) * controlWeight +
            getStat(shooter, 'longShots', 'tir', 75) * longShotWeight) *
            fatigue *
            shooterPosMult +
          (getStat(shooter, 'shotPower', 'tir', 75) - 78) * (0.08 + lowBlockDef * 0.10 + lsFocusBonus * 0.8) +
          assocBonus +
          latePressure;
        defendPower = defEval.defense * 0.48 + defEval.gkSave * 0.52 + lowBlockDef * CONFIG.lowBlockCentralDefBonus;
      }

      // Marcaje individual si el defensor asignado sigue en el campo
      const marking = (defTeam.orders?.manMarkings || []).find((m) => m.targetId === String(shooter.id));
      if (marking) {
        const marker = defTeam.players.find((p) => String(p.id) === marking.markerId && !defSentOff.has(p.id));
        if (marker) {
          const markerFat = getFatigueMultiplier(marker, minute, defTac.press, defEntries[marker.id] || 0);
          const markerSkill =
            (getStat(marker, 'defAwareness', 'def', 75) * 0.45 +
              getStat(marker, 'standingTackle', 'def', 75) * 0.35 +
              getStat(marker, 'strength', 'fis', 75) * 0.20) *
            markerFat *
            getPositionMultiplier(marker);
          const attackerEscape =
            (getStat(shooter, 'dribbling', 'reg', 75) * 0.55 + getStat(shooter, 'agility', 'reg', 75) * 0.45) *
            fatigue;
          const markPenalty = clamp(2.5 + (markerSkill - attackerEscape) * 0.14, 0.5, 5.5);
          defendPower += markPenalty;
        }
      }

      // Duelo defensivo: posibilidad de corte/anticipación antes del disparo en jugada abierta
      const isOpenPlay = !['PENALTI', 'FALTA_DIRECTA', 'CORNER', 'TIRO_LEJANO'].includes(playType);
      if (isOpenPlay) {
        const corteProb = clamp(CONFIG.corteBaseProb + (defendPower - attackPower) * 0.005, 0.06, 0.26);
        if (Math.random() < corteProb) {
          const defender = pickDefender(defTeam.players, defSentOff, defTeam.orders);
          recentActors[defender.id] = (recentActors[defender.id] || 0) + 0.5;
          const corteText =
            playType === 'JUGADA_INDIVIDUAL'
              ? `¡CORTE providencial de ${defender.name}! Frena en seco la incursión individual de ${shooter.name}.`
              : playType === 'CONTRA'
              ? `¡Anticipación de ${defender.name}! Corta el contragolpe de ${attName} antes de que ${shooter.name} arme la pierna.`
              : playType === 'JUGADA_CORAL'
              ? `¡Intercepción clave de ${defender.name}! Desbarata la triangulación de ${attName} en la frontal.`
              : `¡Cruce salvador de ${defender.name}! Bloquea el intento de ${shooter.name} (${attName}).`;
          const corteEv = {
            minute,
            type: 'CORTE',
            playType,
            team: defName,
            actorId: defender.id,
            actorName: defender.name,
            score1: match.score1,
            score2: match.score2,
            text: corteText,
            engineText: corteText,
            context: {
              attackingTeam: attName,
              defendingTeam: defName,
              scoreBefore1: match.score1,
              scoreBefore2: match.score2,
              defenderId: defender.id,
              defenderName: defender.name,
              targetName: shooter.name,
              manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size }
            }
          };
          match.matchScript.push(corteEv);
          updateLivePossession(match);
          if (match.cursor >= match.timeline.length && !match.pendingPenalty) {
            match.finished = true;
          }
          return [corteEv];
        }
      }

      const diff = attackPower - defendPower;
      goalProb = clamp(goalProb + diff * CONFIG.goalDiffSlope, CONFIG.goalProbMin, CONFIG.goalProbMax);
      saveProb = clamp(saveProb - diff * 0.004, CONFIG.saveProbMin, CONFIG.saveProbMax);
    }

    const outcome = Math.random();
    const scoreBefore1 = match.score1;
    const scoreBefore2 = match.score2;
    const strikeDetail = pickStrikeDetail(shooter, playType);
    const gk = defEval.gk;
    const chainCtx = chainPassers.length
      ? [...chainPassers, shooter].map((p) => ({ id: p.id, name: p.name }))
      : null;
    const fatigueCtx = {
      shooter: getFatiguePct(shooter, minute, attTac.press, attEntries[shooter.id] || 0),
      ...(assister ? { assist: getFatiguePct(assister, minute, attTac.press, attEntries[assister.id] || 0) } : {}),
      gk: getFatiguePct(gk, minute, defTac.press, defEntries[gk.id] || 0)
    };
    const basePlayContext = {
      attackingTeam: attName,
      defendingTeam: defName,
      scoreBefore1,
      scoreBefore2,
      gkId: gk.id,
      gkName: gk.name,
      ...(assister ? { assistId: assister.id, assistName: assister.name } : {}),
      ...(chainCtx ? { chain: chainCtx } : {}),
      ...(presser ? { presserId: presser.id, presserName: presser.name } : {}),
      strikeDetail,
      manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
      fatiguePct: fatigueCtx
    };

    attStats.shots.total += 1;

    if (outcome < goalProb) {
      attStats.shots.on += 1;
      attStats.goals += 1;
      if (isTeam1Attacking) match.score1 += 1;
      else match.score2 += 1;
      recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;

      let text = `¡GOOOL de ${shooter.name}! (${attName})`;
      if (playType === 'PENALTI') text = `¡GOOOL de penalti de ${shooter.name} para ${attName}!`;
      else if (playType === 'FALTA_DIRECTA') text = `¡GOLAZO de falta directa de ${shooter.name} para ${attName}!`;
      else if (playType === 'CORNER') text = `¡GOOOL de ${shooter.name}! Cabezazo a la salida del córner${assister ? ` botado por ${assister.name}` : ''}.`;
      else if (playType === 'CENTRO_ALTO') text = `¡GOOOL de ${shooter.name}! Cabezazo tras un centro al área${assister ? ` de ${assister.name}` : ''}.`;
      else if (playType === 'CONTRA') text = `¡GOOOL de ${shooter.name} al contragolpe${assister ? ` tras pase de ${assister.name}` : ''}!`;
      else if (playType === 'BANDA') text = `¡GOOOL de ${shooter.name}! Define tras jugada por banda${assister ? ` con asistencia de ${assister.name}` : ''}.`;
      else if (playType === 'JUGADA_INDIVIDUAL') text = `¡GOLAZO INDIVIDUAL de ${shooter.name}! Deja atrás a su marca y define para ${attName}.`;
      else if (playType === 'JUGADA_CORAL' && chainCtx) text = `¡GOOOL CORAL de ${attName}! Gran triangulación entre ${chainCtx.map((c) => c.name).join(', ')} que culmina en la red.`;
      else if (playType === 'TIRO_LEJANO') text = `¡MISIL Y GOLAZO de ${shooter.name} desde fuera del área para ${attName}!`;
      else if (playType === 'ROBO_PRESION') text = `¡GOOOL de ${shooter.name}! ${presser ? `${presser.name} roba arriba tras presión y ` : ''}${shooter.name} define sin piedad para ${attName}.`;
      else if (assister) text = `¡GOOOL de ${shooter.name} tras asistencia de ${assister.name}!`;

      generated.push({
        minute,
        type: 'GOL',
        playType,
        team: attName,
        actorId: shooter.id,
        actorName: shooter.name,
        assistId: assister ? assister.id : null,
        assistName: assister ? assister.name : null,
        score1: match.score1,
        score2: match.score2,
        text,
        context: basePlayContext
      });
    } else if (outcome < goalProb + saveProb) {
      attStats.shots.on += 1;
      defStats.saves += 1;
      recentActors[gk.id] = (recentActors[gk.id] || 0) + 0.5;

      const text =
        playType === 'PENALTI'
          ? `¡PARADÓN de ${gk.name}! Le detiene el penalti a ${shooter.name}.`
          : playType === 'FALTA_DIRECTA'
          ? `¡VUELO Y PARADÓN de ${gk.name}! Saca de la escuadra el libre directo de ${shooter.name}.`
          : playType === 'TIRO_LEJANO'
          ? `¡MANO SALVADORA de ${gk.name}! Despeja a córner un latigazo lejano de ${shooter.name}.`
          : playType === 'JUGADA_INDIVIDUAL'
          ? `¡PARADÓN de ${gk.name}! Frustra la jugada individual de ${shooter.name} en el mano a mano.`
          : playType === 'JUGADA_CORAL' && chainCtx
          ? `¡MILAGRO de ${gk.name}! Tapa el remate de ${shooter.name} tras una gran combinación con ${chainCtx.slice(0, -1).map((c) => c.name).join(' y ')}.`
          : `¡PARADÓN de ${gk.name}! Salva a ${defName} tras un remate de ${shooter.name}.`;

      generated.push({
        minute,
        type: 'PARADON',
        playType,
        team: defName,
        actorId: gk.id,
        actorName: gk.name,
        shooterId: shooter.id,
        shooterName: shooter.name,
        score1: match.score1,
        score2: match.score2,
        text,
        context: basePlayContext
      });
    } else {
      attStats.shots.off += 1;
      recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;

      const text =
        playType === 'PENALTI'
          ? `¡FUERA! ${shooter.name} falla el penalti para ${attName}.`
          : playType === 'FALTA_DIRECTA'
          ? `Lanzamiento de falta directa de ${shooter.name} (${attName}) que se marcha rozando el palo.`
          : playType === 'CORNER' || playType === 'CENTRO_ALTO'
          ? `Remate de cabeza de ${shooter.name} (${attName}) que sale rozando el larguero.`
          : playType === 'TIRO_LEJANO'
          ? `¡AL LARGUERO! Zurdazo lejano de ${shooter.name} (${attName}) que estremece la madera.`
          : playType === 'JUGADA_INDIVIDUAL'
          ? `Gran slalom en solitario de ${shooter.name} (${attName}), aunque su disparo final sale desviado.`
          : playType === 'JUGADA_CORAL' && chainCtx
          ? `Preciosa pared entre ${chainCtx.map((c) => c.name).join(', ')}, pero el remate final se marcha fuera.`
          : playType === 'ROBO_PRESION'
          ? `${presser ? `${presser.name} roba en la presión alta y cede a ` : ''}${shooter.name}, cuyo disparo rápido sale rozando el poste.`
          : `Ocasión clara de ${shooter.name} (${attName}), pero su disparo se marcha fuera.`;

      generated.push({
        minute,
        type: 'OCASION',
        playType,
        team: attName,
        actorId: shooter.id,
        actorName: shooter.name,
        assistId: assister ? assister.id : null,
        assistName: assister ? assister.name : null,
        score1: match.score1,
        score2: match.score2,
        text,
        context: basePlayContext
      });
    }
  }

  generated.forEach((ev) => {
    ev.engineText = ev.text;
    match.matchScript.push(ev);
  });

  updateLivePossession(match);
  if (match.cursor >= match.timeline.length && !match.pendingPenalty) {
    match.finished = true;
  }
  return generated;
}

async function narrateLiveEvents(match, newEvents) {
  if (!newEvents.length) return null;
  const startIdx = match.matchScript.length - newEvents.length;
  const payload = {
    matchScript: newEvents,
    playersById: match.playersById,
    formations: { team1: match.team1.formation, team2: match.team2.formation },
    tacticsText: { team1: match.team1.tactic, team2: match.team2.tactic },
    tacticsApplied: { team1: match.team1.tactics, team2: match.team2.tactics },
    ordersApplied: { team1: match.team1.orders, team2: match.team2.orders },
    stats: match.stats
  };

  const { prompt, systemInstruction } = buildNarrationPrompt(payload);
  const recentNotes = match.pendingTacticalNotes.splice(0, 4);
  const extraCtx = recentNotes.length
    ? `\n\nCAMBIOS Y AJUSTES TÁCTICOS RECIENTES EN VIVO (menciónalos solo si encajan con los protagonistas):\n- ${recentNotes.join('\n- ')}`
    : '';

  const { parsed, model } = await callGeminiJSON(prompt + extraCtx, {
    systemInstruction,
    temperature: 0.85,
    maxOutputTokens: 1200
  });

  const list = Array.isArray(parsed?.narrations)
    ? parsed.narrations
    : Array.isArray(parsed)
    ? parsed
    : [];

  newEvents.forEach((ev, localIdx) => {
    const item = list.find((x) => x && x.index === localIdx) || list[localIdx];
    const txt = typeof item === 'string' ? item.trim() : item?.text?.trim();
    if (txt) {
      ev.aiText = txt;
      if (match.matchScript[startIdx + localIdx]) {
        match.matchScript[startIdx + localIdx].aiText = txt;
      }
    }
  });
  return model;
}

app.post('/partido/iniciar', (req, res) => {
  try {
    const { team1, team2 } = req.body || {};
    if (!team1?.players?.length || !team2?.players?.length) {
      return res.status(400).json({ error: 'Debes enviar team1 y team2 con 11 titulares.' });
    }

    const name1 = team1.name || 'Local';
    const name2 = team2.name || 'Visitante';
    const tac1 = normalizeTactics(team1.tactics);
    const tac2 = normalizeTactics(team2.tactics);

    const playersById = {};
    const entryMinutes1 = {};
    const entryMinutes2 = {};

    const starters1 = team1.players.slice(0, 11).map((p, idx) => ({ ...p, slotIndex: idx }));
    const bench1 = Array.isArray(team1.bench) ? team1.bench.slice(0, 3) : [];
    const starters2 = team2.players.slice(0, 11).map((p, idx) => ({ ...p, slotIndex: idx }));
    const bench2 = Array.isArray(team2.bench) ? team2.bench.slice(0, 3) : [];

    starters1.forEach((p) => {
      playersById[String(p.id)] = serializePlayerForNarration(p, name1);
      entryMinutes1[p.id] = 0;
    });
    bench1.forEach((p) => {
      playersById[String(p.id)] = serializePlayerForNarration(p, name1);
    });
    starters2.forEach((p) => {
      playersById[String(p.id)] = serializePlayerForNarration(p, name2);
      entryMinutes2[p.id] = 0;
    });
    bench2.forEach((p) => {
      playersById[String(p.id)] = serializePlayerForNarration(p, name2);
    });

    const matchId = crypto.randomUUID();
    const match = {
      id: matchId,
      minute: 0,
      score1: 0,
      score2: 0,
      finished: false,
      cursor: 0,
      timeline: buildMatchTimeline(tac1, tac2),
      team1: {
        name: name1,
        formation: team1.formation || '4-3-3',
        tactic: team1.tactic || '',
        tactics: tac1,
        orders: normalizeOrders(team1.orders, starters1, starters2),
        players: starters1,
        bench: bench1,
        subsLeft: Math.min(3, bench1.length || 3)
      },
      team2: {
        name: name2,
        formation: team2.formation || '4-3-3',
        tactic: team2.tactic || '',
        tactics: tac2,
        orders: normalizeOrders(team2.orders, starters2, starters1),
        players: starters2,
        bench: bench2,
        subsLeft: Math.min(3, bench2.length || 3)
      },
      sentOff1: new Set(),
      sentOff2: new Set(),
      yellowCards: {},
      entryMinutes1,
      entryMinutes2,
      recentActors1: {},
      recentActors2: {},
      attacks1: 0,
      attacks2: 0,
      playersById,
      matchScript: [],
      pendingTacticalNotes: [],
      pendingPenalty: null,
      stats: {
        team1: {
          name: name1,
          goals: 0,
          possession: 50,
          shots: { total: 0, on: 0, off: 0 },
          saves: 0,
          corners: 0,
          fouls: 0,
          yellowCards: 0,
          redCards: 0
        },
        team2: {
          name: name2,
          goals: 0,
          possession: 50,
          shots: { total: 0, on: 0, off: 0 },
          saves: 0,
          corners: 0,
          fouls: 0,
          yellowCards: 0,
          redCards: 0
        }
      }
    };

    liveMatches.set(matchId, match);
    return res.json({ matchId, state: serializeLiveState(match) });
  } catch (error) {
    console.error('Error en /partido/iniciar:', error);
    return res.status(500).json({ error: error.message || 'No se pudo iniciar el partido' });
  }
});

app.post('/partido/orden', async (req, res) => {
  try {
    const { matchId, teamNum, orderText, manual } = req.body || {};
    const match = liveMatches.get(matchId);
    if (!match) {
      return res.status(404).json({ error: 'Partido en vivo no encontrado (reinicia el partido).' });
    }
    if (match.finished) {
      return res.status(400).json({ error: 'El partido ya ha finalizado.' });
    }
    const cleanOrder = String(orderText || '').trim();
    const hasManual = manual && typeof manual === 'object';
    if (!cleanOrder && !hasManual) {
      return res.status(400).json({ error: 'Escribe una orden táctica o realiza un cambio manual.' });
    }

    const isTeam1 = Number(teamNum) === 1;
    const team = isTeam1 ? match.team1 : match.team2;
    const oppTeam = isTeam1 ? match.team2 : match.team1;
    const sentOff = isTeam1 ? match.sentOff1 : match.sentOff2;
    const entries = isTeam1 ? match.entryMinutes1 : match.entryMinutes2;

    const onPitchList = team.players.map((p) => ({
      id: p.id,
      name: p.name,
      pos: p.pos,
      assignedPos: getAssignedPos(p),
      ovr: p.ovr,
      fatiguePct: getFatiguePct(p, match.minute, team.tactics.press, entries[p.id] || 0),
      yellows: match.yellowCards[p.id] || 0,
      sentOff: sentOff.has(p.id)
    }));

    const benchList = team.bench.map((p) => ({
      id: p.id,
      name: p.name,
      pos: p.pos,
      ovr: p.ovr
    }));

    const oppList = oppTeam.players.map((p) => ({
      id: p.id,
      name: p.name,
      pos: getAssignedPos(p)
    }));

    const hasPendingPenaltyForTeam =
      Boolean(match.pendingPenalty) &&
      ((match.pendingPenalty.isTeam1Attacking && isTeam1) || (!match.pendingPenalty.isTeam1Attacking && !isTeam1));

    let parsed;
    let model = null;

    if (cleanOrder) {
      const prompt = `Eres el asistente táctico de ${team.name} en el minuto ${match.minute}' (marcador ${match.score1}-${match.score2}).
El entrenador acaba de dar esta orden en vivo: "${cleanOrder}"

ESTADO ACTUAL DEL EQUIPO:
- Formación actual: "${team.formation}" (formaciones válidas: ${JSON.stringify(Object.keys(FORMATION_ROLES))})
- Diales actuales (0 a 1): ${JSON.stringify(team.tactics)}
- Órdenes individuales actuales: ${JSON.stringify(team.orders || {})}
- Penalti pendiente a favor de este equipo ahora mismo: ${hasPendingPenaltyForTeam ? 'SÍ' : 'NO'}
- Cambios restantes: ${team.subsLeft}
- Jugadores en el campo: ${JSON.stringify(onPitchList)}
- Banquillo disponible: ${JSON.stringify(benchList)}
- Rivales en el campo: ${JSON.stringify(oppList)}

INSTRUCCIONES:
1. Ajusta los 7 diales ("possession", "directness", "width", "crosses", "press", "defLine", "aggression") entre 0 y 1 partiendo de los actuales y aplicando la orden del entrenador.
2. Si pide cambiar de formación, devuelve "formation" con una de las válidas; si no, pon null.
3. SUSTITUCIONES: Si el entrenador pide sustituir, cambiar, meter o sacar a un jugador (ej.: "saca a Pelé y mete a Cristiano", "mete a X por Y"), DEBES incluir {"outId":"<id>","inId":"<id>"} en "substitutions" usando los "id" exactos de campo (no expulsados) y banquillo. Si NO pide cambios de jugadores (solo táctica o esquema como "pasa a 5-4-1", "muy defensivo"), devuelve "substitutions": [].
4. CAMBIOS DE POSICIÓN EN EL CAMPO: Si pide intercambiar o mover de sitio a dos jugadores que YA están en el campo (ej.: "intercambia de banda a Best y Figo", "cambia de posición a X y Y"), devuelve {"idA":"<id>","idB":"<id>"} en "swaps" usando sus "id" exactos. Si no, devuelve "swaps": [].
5. ÓRDENES INDIVIDUALES ("orders"): Si pide buscar a un jugador en ataque ("targetAttackers": [{"id":"...","playType":"ANY"|"CENTRO_ALTO"|"CONTRA"|"BANDA"|"CENTRO"}]), canalizar el juego ("playmakers": ["..."]), marcajes individuales ("manMarkings": [{"markerId":"<id propio>","targetId":"<id rival>"}]), tiros lejanos ("longShotFocus": true|false) o lanzadores ("setPieceTakers": {"penaltyId":null,"freeKickId":null,"cornerId":null}), devuelve el objeto "orders" actualizado; si no cambia nada de esto, devuelve null.
6. PENALTI PENDIENTE ("penaltyTakerId"): Si hay un penalti pendiente a favor y el entrenador indica quién lo lanza (ej.: "este lo tira Ronaldo", "que tire Messi"), pon su "id" exacto en "penaltyTakerId"; si no, pon null.
7. Escribe en "summary" una frase breve y clara en español resumiendo lo aplicado.

Responde ÚNICAMENTE con JSON válido:
{"tactics":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"formation":null,"substitutions":[],"swaps":[],"orders":null,"penaltyTakerId":null,"summary":"..."}`;

      const aiRes = await callGeminiJSON(prompt, { temperature: 0.25, maxOutputTokens: 800 });
      parsed = aiRes.parsed || {};
      model = aiRes.model || null;
      team.tactics = normalizeTactics(parsed.tactics || team.tactics);
      team.tactic = cleanOrder;
      if (parsed.orders && typeof parsed.orders === 'object') {
        team.orders = normalizeOrders(parsed.orders, [...team.players, ...team.bench], oppTeam.players);
      }
    } else {
      parsed = {
        formation: manual.formation || null,
        substitutions: Array.isArray(manual.substitutions) ? manual.substitutions : [],
        swaps: Array.isArray(manual.swaps) ? manual.swaps : [],
        summary: manual.summary || null
      };
    }

    const findIdxByIdOrName = (list, key) => {
      if (!key) return -1;
      const k = String(key).trim().toLowerCase();
      let idx = list.findIndex((p) => String(p.id).toLowerCase() === k);
      if (idx === -1) idx = list.findIndex((p) => String(p.name).trim().toLowerCase() === k);
      return idx;
    };

    const appliedSubs = [];
    const reqSubs = Array.isArray(parsed.substitutions) ? parsed.substitutions : [];
    for (const sub of reqSubs) {
      if (team.subsLeft <= 0) break;
      const outIdx = findIdxByIdOrName(team.players, sub?.outId);
      const inIdx = findIdxByIdOrName(team.bench, sub?.inId);
      if (outIdx === -1 || inIdx === -1) continue;
      const outPlayer = team.players[outIdx];
      if (sentOff.has(outPlayer.id)) continue;

      const [inPlayer] = team.bench.splice(inIdx, 1);
      team.players[outIdx] = {
        ...inPlayer,
        assignedPos: outPlayer.assignedPos || outPlayer.pos,
        slotIndex: outPlayer.slotIndex ?? outIdx
      };
      entries[inPlayer.id] = match.minute;
      team.subsLeft -= 1;
      match.playersById[String(inPlayer.id)] = serializePlayerForNarration(team.players[outIdx], team.name);
      appliedSubs.push({ outName: outPlayer.name, inName: inPlayer.name });
    }

    const appliedSwaps = [];
    const reqSwaps = Array.isArray(parsed.swaps) ? parsed.swaps : [];
    for (const sw of reqSwaps) {
      const idxA = findIdxByIdOrName(team.players, sw?.idA);
      const idxB = findIdxByIdOrName(team.players, sw?.idB);
      if (idxA === -1 || idxB === -1 || idxA === idxB) continue;
      const pA = team.players[idxA];
      const pB = team.players[idxB];
      const posA = pA.assignedPos || pA.pos;
      const posB = pB.assignedPos || pB.pos;
      const slotA = pA.slotIndex ?? idxA;
      const slotB = pB.slotIndex ?? idxB;

      team.players[idxA] = { ...pB, assignedPos: posA, slotIndex: slotA };
      team.players[idxB] = { ...pA, assignedPos: posB, slotIndex: slotB };
      match.playersById[String(pA.id)] = serializePlayerForNarration(team.players[idxB], team.name);
      match.playersById[String(pB.id)] = serializePlayerForNarration(team.players[idxA], team.name);
      appliedSwaps.push({ nameA: pA.name, nameB: pB.name });
    }

    let formationChanged = false;
    if (typeof parsed.formation === 'string' && FORMATION_ROLES[parsed.formation] && parsed.formation !== team.formation) {
      team.formation = parsed.formation;
      const roles = FORMATION_ROLES[parsed.formation];
      team.players = team.players.map((p, idx) => ({
        ...p,
        assignedPos: roles[idx] || p.assignedPos || p.pos,
        slotIndex: idx
      }));
      formationChanged = true;
    }

    updateLivePossession(match);

    if (!cleanOrder && appliedSubs.length === 0 && appliedSwaps.length === 0 && !formationChanged) {
      return res.status(400).json({ error: 'No se pudo aplicar el cambio: jugador expulsado o no disponible.' });
    }

    if (hasPendingPenaltyForTeam && parsed.penaltyTakerId) {
      const takerIdx = findIdxByIdOrName(team.players, parsed.penaltyTakerId);
      if (takerIdx !== -1 && !sentOff.has(team.players[takerIdx].id)) {
        match.pendingPenalty.takerId = team.players[takerIdx].id;
      }
    }

    const subsText = appliedSubs.length
      ? `Cambios en ${team.name}: ${appliedSubs.map((s) => `entra ${s.inName} por ${s.outName}`).join(', ')}. `
      : '';
    const summaryText = String(parsed.summary || `${subsText}Ajuste táctico aplicado en ${team.name}.`).trim();
    const fullText = subsText && !summaryText.includes(appliedSubs[0].inName) ? `${subsText}${summaryText}` : summaryText;

    const tactEvent = {
      minute: match.minute,
      type: appliedSubs.length ? 'CAMBIO' : 'TACTICA',
      playType: appliedSubs.length ? 'SUSTITUCION' : 'AJUSTE_TACTICO',
      team: team.name,
      actorId: null,
      actorName: team.name,
      score1: match.score1,
      score2: match.score2,
      text: fullText,
      engineText: fullText,
      aiText: fullText,
      context: {
        formationChanged,
        formation: team.formation,
        substitutions: appliedSubs
      }
    };

    match.matchScript.push(tactEvent);
    match.pendingTacticalNotes.push(`${team.name} (min ${match.minute}'): ${fullText}`);

    return res.json({
      applied: true,
      event: tactEvent,
      model,
      state: serializeLiveState(match)
    });
  } catch (error) {
    console.error('Error en /partido/orden:', error.message);
    return res.status(502).json({ error: error.message || 'No se pudo procesar la orden táctica' });
  }
});

app.post('/partido/jugada', async (req, res) => {
  try {
    const { matchId, narrateWithAi = true } = req.body || {};
    const match = liveMatches.get(matchId);
    if (!match) {
      return res.status(404).json({ error: 'Partido en vivo no encontrado (reinicia el partido).' });
    }
    if (match.finished || (match.cursor >= match.timeline.length && !match.pendingPenalty)) {
      match.finished = true;
      updateLivePossession(match);
      return res.json({ finished: true, newEvents: [], state: serializeLiveState(match) });
    }

    const newEvents = simulateLiveSlot(match);
    let narrationModel = null;

    if (narrateWithAi && newEvents.length) {
      try {
        narrationModel = await narrateLiveEvents(match, newEvents);
      } catch (err) {
        console.warn('Narración en vivo falló, usando relato base:', err.message);
      }
    }

    return res.json({
      finished: match.finished,
      newEvents,
      narrationModel,
      state: serializeLiveState(match)
    });
  } catch (error) {
    console.error('Error en /partido/jugada:', error);
    return res.status(500).json({ error: error.message || 'Error al simular la jugada' });
  }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`🚀 Motor DUELS dinámico escuchando en http://localhost:${PORT}`);
});
