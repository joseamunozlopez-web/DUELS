require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// =========================================================
// CLIENTE GEMINI EN SERVIDOR (API KEY EN .env)
// =========================================================
const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite'
];

const GEMINI_IMAGE_MODELS = [
  'gemini-2.5-flash-image',
  'gemini-3.1-flash-image-preview'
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

async function callGeminiImage(prompt, options = {}) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Falta GEMINI_API_KEY en el archivo .env');
  }

  let lastError = null;
  for (const model of GEMINI_IMAGE_MODELS) {
    const configs = [
      {
        responseModalities: ['IMAGE'],
        imageConfig: { aspectRatio: options.aspectRatio || '16:9' }
      },
      {
        responseModalities: ['TEXT', 'IMAGE']
      }
    ];

    for (const generationConfig of configs) {
      let res;
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig
          }),
          signal: AbortSignal.timeout(options.timeoutMs || 35000)
        });
      } catch (fetchErr) {
        console.warn(`Gemini Image (${model}) timeout o error de red:`, fetchErr.message);
        lastError = new Error(fetchErr.name === 'TimeoutError' ? `Timeout en ${model}` : fetchErr.message);
        break;
      }

      if (res.ok) {
        const data = await res.json();
        const parts = data?.candidates?.[0]?.content?.parts || [];
        const imgPart = parts.find((p) => p?.inlineData?.data);
        if (imgPart) {
          const mimeType = imgPart.inlineData.mimeType || 'image/png';
          return {
            imageDataUrl: `data:${mimeType};base64,${imgPart.inlineData.data}`,
            model
          };
        }
        lastError = new Error(`El modelo ${model} no devolvió ninguna imagen`);
        continue;
      }

      const errText = await res.text();
      let errDetail = `Error ${res.status}`;
      try {
        const errJson = JSON.parse(errText);
        if (errJson?.error?.message) errDetail = `${res.status}: ${errJson.error.message}`;
      } catch (_) {}
      console.warn(`Gemini Image (${model}) falló:`, res.status, errText);
      lastError = new Error(errDetail);

      if (res.status === 400) {
        // Probar siguiente configuración de generationConfig para este modelo
        continue;
      }
      if (![404, 429, 500, 503, 504].includes(res.status)) {
        throw lastError;
      }
      break;
    }
  }
  throw lastError || new Error('Sin modelos de imagen Gemini disponibles');
}

function describeSkinTone(hex) {
  const map = {
    '#f1c27d': 'light fair skin',
    '#e0ac69': 'warm olive/tan skin',
    '#c68642': 'medium brown skin',
    '#8d5524': 'deep brown skin'
  };
  return map[(hex || '').toLowerCase()] || 'natural skin tone';
}

function describeHair(hairHex, style) {
  if (style === 'bald') return 'bald/shaved head';
  const colorMap = {
    '#1a1110': 'jet black',
    '#2b2118': 'dark brown/black',
    '#3b2f2f': 'dark brown',
    '#4a3728': 'chestnut brown',
    '#8b6914': 'golden brown',
    '#a67c52': 'dirty blonde',
    '#c2a878': 'blonde'
  };
  const styleMap = {
    short: 'short hair',
    long: 'long flowing hair',
    curly: 'curly hair',
    afro: 'voluminous afro hair',
    mullet: 'retro mullet hair'
  };
  const color = colorMap[(hairHex || '').toLowerCase()] || 'dark';
  const hairStyle = styleMap[style] || (style ? `${style} hair` : 'classic football haircut');
  return `${color} ${hairStyle}`;
}

function formatPlayerVisual(player, kitDescription) {
  if (!player) return '';
  const skin = describeSkinTone(player.look?.skin);
  const hair = describeHair(player.look?.hair, player.look?.style);
  const era = player.era ? `${player.era} era` : 'classic era';
  const height = player.height ? `${player.height}cm` : '';
  const country = (player.country || '').replace(/[^\p{L}\p{N}\s.-]/gu, '').trim();
  const details = [country, era, height, skin, hair].filter(Boolean).join(', ');
  return `${player.name} (${details}), wearing ${kitDescription}`;
}

function buildVignettePrompt({ event, playersById = {}, team1Name = 'Local', team2Name = 'Visitante' }) {
  const ctx = event?.context || {};
  const isTeam1Attack = event?.team === team1Name || event?.team === 'Local';
  const atkKit = isTeam1Attack
    ? 'a classic navy blue vintage football jersey with subtle white/gold trim and dark shorts'
    : 'a classic burgundy crimson vintage football jersey with cream trim and dark shorts';
  const defGkKit = isTeam1Attack
    ? 'a classic retro burgundy/black goalkeeper sweater and vintage leather gloves'
    : 'a classic retro navy/emerald goalkeeper sweater and vintage leather gloves';

  const shooterId = event?.shooterId ?? event?.actorId;
  const assistId = event?.assistId ?? ctx.assistId;
  const gkId = ctx.gkId;

  const shooter = shooterId ? playersById[String(shooterId)] : null;
  const assister = assistId ? playersById[String(assistId)] : null;
  const gk = gkId ? playersById[String(gkId)] : null;

  const protagonists = [];
  if (shooter) protagonists.push(`Main attacker: ${formatPlayerVisual(shooter, atkKit)}`);
  else if (event?.actorName) protagonists.push(`Main attacker: ${event.actorName}, wearing ${atkKit}`);

  if (assister && String(assister.id) !== String(shooterId)) {
    protagonists.push(`Assister: ${formatPlayerVisual(assister, atkKit)}`);
  } else if (event?.assistName && event.assistName !== event.actorName) {
    protagonists.push(`Assister: ${event.assistName}, wearing ${atkKit}`);
  }

  if (gk) protagonists.push(`Goalkeeper: ${formatPlayerVisual(gk, defGkKit)}`);
  else if (ctx.gkName) protagonists.push(`Goalkeeper: ${ctx.gkName}, wearing ${defGkKit}`);

  const playTypeMap = {
    CENTRO: 'a sweeping wing cross into the penalty box',
    CENTRO_ALTO: 'a high aerial cross into the box',
    CORNER: 'a dramatic corner kick inside a crowded penalty area',
    CONTRA: 'a blistering counter-attack sprint toward goal',
    BANDA: 'a fast dribble down the flank cutting inside',
    PENALTI: 'a tense penalty kick duel from 11 meters'
  };
  const playAction = playTypeMap[event?.playType] || 'a decisive attacking football play near the penalty area';

  const strike = ctx.strikeDetail;
  let strikeNote = '';
  if (strike?.bodyPart === 'Cabeza') {
    strikeNote = 'The attacker leaps high for a powerful header.';
  } else if (strike?.bodyPart === 'Izquierda') {
    strikeNote = 'The attacker strikes cleanly with the left foot.';
  } else if (strike?.bodyPart === 'Derecha') {
    strikeNote = 'The attacker strikes cleanly with the right foot.';
  }

  let outcomeNote = 'The shot flashes inches past the goalpost.';
  if (event?.type === 'GOL') {
    outcomeNote = 'GOAL! The vintage leather ball flies past the diving goalkeeper into the back of the net.';
  } else if (event?.type === 'PARADON') {
    outcomeNote = 'MIRACULOUS SAVE! The goalkeeper launches into a full-stretch airborne dive, tipping the ball away with gloved fingertips.';
  }

  const narrationSnippet = (event?.aiText || event?.engineText || event?.text || '').slice(0, 280);

  return [
    'STYLE: Vintage 1970s European sports magazine comic panel illustration, expressive black ink linework, warm muted gouache colors, subtle halftone print texture on aged cream paper, classic packed stadium terraces softly blurred in the background. Strictly NO text, NO speech bubbles, NO scoreboards, NO watermarks.',
    `SCENE: ${playAction}. ${strikeNote} ${outcomeNote}`,
    `CHARACTERS (make their real-life facial likeness, hair, build and iconic era unmistakable): ${protagonists.join(' | ')}.`,
    narrationSnippet ? `PLAY CONTEXT: "${narrationSnippet}"` : '',
    'COMPOSITION: Dynamic low-angle action framing capturing the peak moment of the play, anatomically accurate limbs, no modern 3D CGI, no photorealism.'
  ].filter(Boolean).join('\n');
}

function buildNarrationPrompt(matchData) {
  const script = matchData?.matchScript || [];
  const playersById = matchData?.playersById || {};
  const involvedIds = new Set();

  script.forEach((ev) => {
    const ctx = ev.context || {};
    [ev.actorId, ev.assistId, ev.shooterId, ctx.gkId, ctx.assistId].forEach((id) => {
      if (id !== null && id !== undefined) involvedIds.add(String(id));
    });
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
      tactics: matchData?.tacticsApplied?.team1 || {}
    },
    team2: {
      name: matchData?.stats?.team2?.name || 'Visitante',
      formation: matchData?.formations?.team2 || '',
      tacticText: matchData?.tacticsText?.team2 || '',
      tactics: matchData?.tacticsApplied?.team2 || {}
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
      ...(ctx.penaltyPhase ? { penaltyPhase: ctx.penaltyPhase } : {}),
      ...(typeof ctx.foulerYellowsBefore === 'number' ? { foulerYellowsBefore: ctx.foulerYellowsBefore } : {})
    };
  });

  const systemInstruction = `Eres un legendario narrador de fútbol en español (estilo radio clásica apasionada, vibrante, culta y emocionante).
Vas a recibir los datos de un partido histórico ya simulado: tácticas de ambos entrenadores (texto libre + 7 diales entre 0 y 1), todos los stats y características de los futbolistas implicados, y la lista cronológica de jugadas generadas por el motor.

REGLAS OBLIGATORIAS:
1. FIDELIDAD TOTAL: Respeta exactamente el resultado de cada jugada ("engineText", "type", "playType", quién marca/asiste/para/recibe tarjeta, "scoreBefore" y "scoreAfter"). Nunca inventes goles extra ni cambies protagonistas.
2. STATS, PIERNA Y CARACTERÍSTICAS: Analiza los atributos ("rit", "tir", "pas", "reg", "def", "fis", "hea", "sta", "height", "foot", "outOfPosition", "fatiguePct") de los futbolistas implicados en cada jugada.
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
   - PENALTIS EN DOS PARTES: Cuando veas un evento con "type": "PENALTI" ("penaltyPhase": "AVISO"), narra únicamente la señalización de la pena máxima y la máxima tensión previa (el lanzador frente al portero desde los once metros), SIN revelar ni insinuar si será gol, parada o fallo. En la jugada siguiente ("playType": "PENALTI", "penaltyPhase": "RESULTADO"), narra la carrera, el lanzamiento y el desenlace exacto.
6. RITMO Y ESTILO: En español natural y emocionante. Sin emojis ni markdown. 2-4 frases potentes para GOL, ROJA y PARADON; 1-2 frases ágiles para OCASION, AMARILLA y PENALTI (aviso). Evita repetir las mismas muletillas entre jugadas seguidas.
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
  minPlays: 13,
  maxPlays: 17, // exclusivo -> 13..16 jugadas de ataque
  tempoPressWeight: 1.4, // +jugadas si ambos presionan mucho
  tempoDirectWeight: 1.0, // +jugadas si ambos juegan muy directo
  tempoLowBlockPenalty: 1.5, // -jugadas si ambos se encierran en bloque bajo

  // Sensibilidad a la diferencia de nivel/stats (menor = más igualdad en diferencias pequeñas)
  attackShareDivisor: 52, // divisor en probTeam1 = 0.5 + (atkScore1 - atkScore2) / divisor
  attackShareMin: 0.24,
  attackShareMax: 0.76,
  goalDiffSlope: 0.010, // cuánto sube goalProb por cada +1 punto de attackPower - defendPower

  // Probabilidades base de gol y parada según tipo de jugada
  baseGoalProb: {
    CENTRO: 0.21,
    BANDA: 0.21,
    CONTRA: 0.23,
    CENTRO_ALTO: 0.22,
    CORNER: 0.16,
    PENALTI: 0.76
  },
  baseSaveProb: {
    CENTRO: 0.36,
    BANDA: 0.35,
    CONTRA: 0.35,
    CENTRO_ALTO: 0.33,
    CORNER: 0.32,
    PENALTI: 0.16
  },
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

  // Penaltis (dependen de la agresividad defensiva rival)
  penaltyBase: 0.016,
  penaltyAggWeight: 0.024, // 0.016 limpio, 0.028 neutro (~0.40/partido), 0.040 agresivo

  // Córners
  cornerBase: 0.12,
  cornerCrossWeight: 0.09,
  cornerLowBlockBonus: 0.05, // encerrarse atrás concede más córners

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
  return hea * 0.80 + heightBonus;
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
  return {
    id: player.id,
    name: player.name,
    team: teamName,
    pos: natPos,
    assignedPos: asgPos,
    outOfPosition: natPos !== asgPos,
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
  const wingPlayers = outfield.filter((p) => ['EXT', 'LD', 'LI'].includes(getAssignedPos(p)));
  const defPlayers = outfield.filter((p) => ['DFC', 'LD', 'LI'].includes(getAssignedPos(p)));
  const cbPlayers = outfield.filter((p) => getAssignedPos(p) === 'DFC');
  const fwdPlayers = outfield.filter((p) => ['DEL', 'EXT'].includes(getAssignedPos(p)));
  const pressGroup = outfield.filter((p) => ['DEL', 'EXT', 'MCO', 'MC', 'MCD'].includes(getAssignedPos(p)));

  const control =
    avg(
      (midPlayers.length ? midPlayers : outfield).map(
        (p) =>
          (getStat(p, 'shortPassing', 'pas', 75) * 0.58 + getStat(p, 'dribbling', 'reg', 75) * 0.42) *
          fatOf(p) *
          getPositionMultiplier(p)
      )
    ) * manDownPenalty;

  const wingThreat =
    avg(
      (wingPlayers.length ? wingPlayers : outfield).map(
        (p) =>
          (getStat(p, 'sprintSpeed', 'rit', 75) * 0.52 +
            getStat(p, 'crossing', 'pas', 75) * 0.33 +
            getStat(p, 'dribbling', 'reg', 75) * 0.15) *
          fatOf(p) *
          getPositionMultiplier(p)
      )
    ) * manDownPenalty;

  const crosserQuality = avg(
    (wingPlayers.length ? wingPlayers : outfield).map(
      (p) => getStat(p, 'crossing', 'pas', 75) * getPositionMultiplier(p)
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
        getStat(p, 'sprintSpeed', 'rit', 75) *
        fatOf(p) *
        getPositionMultiplier(p)
    )
  );

  // Capacidad física de presión (stamina + ritmo + defensa de medio/ataque)
  const pressQuality = avg(
    (pressGroup.length ? pressGroup : outfield).map((p) => {
      const sta = getStat(p, 'stamina', 'sta', getStat(p, 'stamina', 'fis', 75));
      const rit = getStat(p, 'sprintSpeed', 'rit', 75);
      const def = getStat(p, 'standingTackle', 'def', 70);
      return (sta * 0.45 + rit * 0.35 + def * 0.20) * getPositionMultiplier(p);
    })
  );

  // Calidad de salida de balón atrás (defensa + medios) para resistir presión rival
  const buildUpQuality = avg(
    ([...defPlayers, ...midPlayers].length ? [...defPlayers, ...midPlayers] : outfield).map(
      (p) =>
        (getStat(p, 'shortPassing', 'pas', 75) * 0.65 + getStat(p, 'dribbling', 'reg', 75) * 0.35) *
        getPositionMultiplier(p)
    )
  );

  // Media de resistencia del grupo titular de campo (afecta al desgaste de presionar alto)
  const teamStamina = avg(
    outfield.map((p) => getStat(p, 'stamina', 'sta', getStat(p, 'stamina', 'fis', 75)))
  );

  const aggressionDefBonus = (tactics.aggression - 0.5) * CONFIG.aggressionDefBonus;
  const defense =
    (avg(
      (defPlayers.length ? defPlayers : outfield).map(
        (p) =>
          (getStat(p, 'standingTackle', 'def', 75) * 0.65 + getStat(p, 'strength', 'fis', 75) * 0.35) *
          fatOf(p) *
          getPositionMultiplier(p)
      )
    ) +
      aggressionDefBonus) *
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
    (getStat(gk, 'gkReflexes', 'ovr', 80) * 0.5 + getStat(gk, 'gkDiving', 'ovr', 80) * 0.5) * gkPosMult;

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
    gkSave
  };
}

function pickPlayType(attTac, defTac) {
  const r = Math.random();

  // Los penaltis dependen de la agresividad defensiva del rival
  const penChance = CONFIG.penaltyBase + defTac.aggression * CONFIG.penaltyAggWeight;
  if (r < penChance) return 'PENALTI';

  // Los córners aumentan si atacas por banda/centros o si el rival se encierra atrás
  const lowBlockFactor = clamp(0.5 - defTac.defLine, 0, 0.5) * 2;
  const cornerChance =
    CONFIG.cornerBase + attTac.crosses * CONFIG.cornerCrossWeight + lowBlockFactor * CONFIG.cornerLowBlockBonus;
  if (r < penChance + cornerChance) return 'CORNER';

  const wDirect = 0.22 + attTac.directness * 1.15;
  const wWidth = 0.24 + attTac.width * 1.25;
  const wCenter = 0.44 + attTac.possession * 0.90;
  const total = wDirect + wWidth + wCenter;
  const pick = Math.random() * total;

  if (pick < wDirect) return 'CONTRA';
  if (pick < wDirect + wWidth) {
    return Math.random() < attTac.crosses ? 'CENTRO_ALTO' : 'BANDA';
  }
  return 'CENTRO';
}

function pickShooter(players, playType, recentActors, sentOffIds) {
  const candidates = getOutfield(players, sentOffIds);
  if (playType === 'PENALTI') {
    const weighted = candidates.map((p) => {
      const pos = getAssignedPos(p);
      const base = pos === 'DEL' ? 6 : pos === 'MCO' ? 4 : pos === 'EXT' ? 3 : 1;
      const penStat = getStat(p, 'penalties', 'tir', 75);
      return { player: p, weight: Math.max(0.5, base + (penStat - 70) / 10) };
    });
    return pickWeighted(weighted);
  }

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
    // En juego aéreo, los equipos buscan claramente a sus mejores cabeceadores / torres
    const finishBonus = isAerial
      ? Math.max(-0.5, (getAerialRating(p) - 70) / 10)
      : (getStat(p, 'finishing', 'tir', 75) - 70) / 36;

    const repeatCount = recentActors[p.id] || 0;
    const antiRepeat = Math.max(0.32, 1 - repeatCount * 0.25);

    return {
      player: p,
      weight: Math.max(0.15, (baseWeight + finishBonus) * antiRepeat)
    };
  });

  return pickWeighted(weighted);
}

function pickAssister(players, shooter, playType, sentOffIds) {
  if (playType === 'PENALTI') return null;

  const noAssistProb = playType === 'CENTRO' ? 0.35 : playType === 'CONTRA' ? 0.30 : 0.10;
  if (Math.random() < noAssistProb) return null;

  const candidates = getOutfield(players, sentOffIds).filter((p) => p.id !== shooter.id);
  if (!candidates.length) return null;

  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    let w = 1;
    if (playType === 'CORNER') {
      w = ['EXT', 'MCO', 'MC', 'LD', 'LI'].includes(pos) ? 4.5 : 0.8;
    } else if (playType === 'BANDA' || playType === 'CENTRO_ALTO') {
      w = ['EXT', 'LD', 'LI'].includes(pos) ? 5.5 : 1.0;
    } else {
      w = ['MCO', 'MC', 'EXT', 'MCD'].includes(pos) ? 4.0 : 1.0;
    }
    const passBonus = (getStat(p, 'vision', 'pas', 75) - 70) / 35;
    return { player: p, weight: Math.max(0.2, w + passBonus) };
  });

  return pickWeighted(weighted);
}

function pickFouler(players, sentOffIds) {
  const candidates = getOutfield(players, sentOffIds);
  const weighted = candidates.map((p) => {
    const pos = getAssignedPos(p);
    const w = ['DFC', 'MCD', 'LD', 'LI'].includes(pos) ? 4.0 : pos === 'MC' ? 2.5 : 1.0;
    return { player: p, weight: w };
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

app.post('/simular', (req, res) => {
  try {
    const { team1, team2 } = req.body;

    if (!team1?.players?.length || !team2?.players?.length) {
      return res.status(400).json({
        error: 'Debes enviar team1 y team2 con un array "players" de 11 jugadores cada uno.'
      });
    }

    const name1 = team1.name || 'Local';
    const name2 = team2.name || 'Visitante';
    const tac1 = normalizeTactics(team1.tactics);
    const tac2 = normalizeTactics(team2.tactics);

    const playersById = {};
    for (const p of team1.players) {
      playersById[String(p.id)] = serializePlayerForNarration(p, name1);
    }
    for (const p of team2.players) {
      playersById[String(p.id)] = serializePlayerForNarration(p, name2);
    }

    const sentOff1 = new Set();
    const sentOff2 = new Set();
    const yellowCards = {};

    // Calcular ritmo de partido (número de jugadas de ataque, independiente de tarjetas)
    const avgPress = (tac1.press + tac2.press) / 2;
    const avgDirect = (tac1.directness + tac2.directness) / 2;
    const avgLowBlock = (clamp(0.5 - tac1.defLine, 0, 0.5) + clamp(0.5 - tac2.defLine, 0, 0.5));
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

    // Generar posibles eventos disciplinarios en ventanas separadas (sin restar jugadas de ataque)
    const avgAggression = (tac1.aggression + tac2.aggression) / 2;
    const cardChance = clamp(
      CONFIG.cardCheckBase + avgAggression * CONFIG.cardCheckAggWeight,
      CONFIG.cardCheckMin,
      CONFIG.cardCheckMax
    );
    const timeline = minutePool.map((minute) => ({ minute, kind: 'ATTACK' }));

    // Evaluar 12 ventanas de disciplina (~1 cada 7.5 min)
    for (let w = 0; w < 12; w++) {
      if (Math.random() < cardChance) {
        const min = Math.round(clamp(5 + w * 7 + rand(-3, 3), 2, 89));
        timeline.push({ minute: min, kind: 'CARD' });
      }
    }
    timeline.sort((a, b) => {
      if (a.minute !== b.minute) return a.minute - b.minute;
      return a.kind === 'CARD' ? -1 : 1; // tarjetas primero si coinciden en minuto
    });

    let score1 = 0;
    let score2 = 0;
    const stats = {
      team1: {
        name: name1,
        goals: 0,
        possession: 50,
        shots: { total: 0, on: 0, off: 0 },
        saves: 0,
        corners: 0,
        fouls: Math.round(clamp(6 + tac1.aggression * 10 + rand(-2, 2), 4, 22)),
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
        fouls: Math.round(clamp(6 + tac2.aggression * 10 + rand(-2, 2), 4, 22)),
        yellowCards: 0,
        redCards: 0
      }
    };

    const matchScript = [];
    const recentActors1 = {};
    const recentActors2 = {};
    let attacks1 = 0;
    let attacks2 = 0;

    for (let i = 0; i < timeline.length; i++) {
      const slot = timeline[i];
      const minute = slot.minute;
      const ev1 = evaluateTeam(team1, minute, sentOff1, tac1);
      const ev2 = evaluateTeam(team2, minute, sentOff2, tac2);

      if (slot.kind === 'CARD') {
        const probTeam1Card = clamp(0.5 + (tac1.aggression - tac2.aggression) * 0.42, 0.16, 0.84);
        const isTeam1Card = Math.random() < probTeam1Card;
        const cardTeam = isTeam1Card ? team1 : team2;
        const cardName = isTeam1Card ? name1 : name2;
        const oppName = isTeam1Card ? name2 : name1;
        const cardStats = isTeam1Card ? stats.team1 : stats.team2;
        const cardSentOff = isTeam1Card ? sentOff1 : sentOff2;
        const cardTac = isTeam1Card ? tac1 : tac2;

        const fouler = pickFouler(cardTeam.players, cardSentOff);
        const yellowsBefore = yellowCards[fouler.id] || 0;
        const alreadyYellow = yellowsBefore >= 1;
        const directRedChance = CONFIG.directRedBase + cardTac.aggression * CONFIG.directRedAggWeight;
        const isDirectRed = Math.random() < directRedChance && cardSentOff.size < CONFIG.maxRedCardsPerTeam;
        const scoreBefore1 = score1;
        const scoreBefore2 = score2;

        if ((alreadyYellow || isDirectRed) && cardSentOff.size < CONFIG.maxRedCardsPerTeam) {
          cardSentOff.add(fouler.id);
          cardStats.redCards += 1;
          cardStats.fouls += 1;
          matchScript.push({
            minute,
            type: 'ROJA',
            playType: isDirectRed ? 'ROJA_DIRECTA' : 'DOBLE_AMARILLA',
            team: cardName,
            actorId: fouler.id,
            actorName: fouler.name,
            score1,
            score2,
            text: isDirectRed
              ? `¡Tarjeta ROJA directa para ${fouler.name}! ${cardName} se queda con uno menos.`
              : `¡Segunda amarilla y expulsión para ${fouler.name}! ${cardName} jugará con uno menos.`,
            context: {
              cardTeam: cardName,
              opponentTeam: oppName,
              scoreBefore1,
              scoreBefore2,
              foulerYellowsBefore: yellowsBefore,
              manDown: { team1: sentOff1.size, team2: sentOff2.size },
              fatiguePct: { actor: getFatiguePct(fouler, minute, cardTac.press) }
            }
          });
        } else {
          yellowCards[fouler.id] = yellowsBefore + 1;
          cardStats.yellowCards += 1;
          cardStats.fouls += 1;
          matchScript.push({
            minute,
            type: 'AMARILLA',
            playType: 'FALTA',
            team: cardName,
            actorId: fouler.id,
            actorName: fouler.name,
            score1,
            score2,
            text: `Tarjeta amarilla para ${fouler.name} (${cardName}) tras una falta.`,
            context: {
              cardTeam: cardName,
              opponentTeam: oppName,
              scoreBefore1,
              scoreBefore2,
              foulerYellowsBefore: yellowsBefore,
              manDown: { team1: sentOff1.size, team2: sentOff2.size },
              fatiguePct: { actor: getFatiguePct(fouler, minute, cardTac.press) }
            }
          });
        }
        continue;
      }

      // Reparto de jugadas de ataque según encaje táctico, control, bandas y presión
      const pressEffect1 = computePressEffect(ev1, ev2, tac1, tac2, minute);
      const pressEffect2 = computePressEffect(ev2, ev1, tac2, tac1, minute);

      // Premia abrir a banda si realmente tienes buenos extremos/carrileros
      const widthBlend1 = 0.25 + tac1.width * 0.40;
      const widthBlend2 = 0.25 + tac2.width * 0.40;

      // Si juegas mucho a posesión y tienes buenos pasadores, generas más volumen
      const possAttackBonus1 = (tac1.possession - 0.5) * 3.0 * clamp((ev1.control - 75) / 18, 0.2, 1.3);
      const possAttackBonus2 = (tac2.possession - 0.5) * 3.0 * clamp((ev2.control - 75) / 18, 0.2, 1.3);

      const atkScore1 =
        ev1.control * (1 - widthBlend1) + ev1.wingThreat * widthBlend1 + pressEffect1 + possAttackBonus1;
      const atkScore2 =
        ev2.control * (1 - widthBlend2) + ev2.wingThreat * widthBlend2 + pressEffect2 + possAttackBonus2;

      const probTeam1 = clamp(
        0.5 + (atkScore1 - atkScore2) / CONFIG.attackShareDivisor,
        CONFIG.attackShareMin,
        CONFIG.attackShareMax
      );
      const isTeam1Attacking = Math.random() < probTeam1;

      if (isTeam1Attacking) attacks1 += 1;
      else attacks2 += 1;

      const attTeam = isTeam1Attacking ? team1 : team2;
      const attEval = isTeam1Attacking ? ev1 : ev2;
      const defEval = isTeam1Attacking ? ev2 : ev1;
      const attTac = isTeam1Attacking ? tac1 : tac2;
      const defTac = isTeam1Attacking ? tac2 : tac1;
      const attSentOff = isTeam1Attacking ? sentOff1 : sentOff2;
      const attStats = isTeam1Attacking ? stats.team1 : stats.team2;
      const defStats = isTeam1Attacking ? stats.team2 : stats.team1;
      const attName = isTeam1Attacking ? name1 : name2;
      const defName = isTeam1Attacking ? name2 : name1;
      const recentActors = isTeam1Attacking ? recentActors1 : recentActors2;

      const playType = pickPlayType(attTac, defTac);
      if (playType === 'CORNER') attStats.corners += 1;

      const shooter = pickShooter(attTeam.players, playType, recentActors, attSentOff);
      const assister = pickAssister(attTeam.players, shooter, playType, attSentOff);
      const fatigue = getFatigueMultiplier(shooter, minute, attTac.press);
      const shooterPosMult = getPositionMultiplier(shooter);

      let goalProb = CONFIG.baseGoalProb[playType] ?? 0.21;
      let saveProb = CONFIG.baseSaveProb[playType] ?? 0.35;

      if (playType === 'PENALTI') {
        const penDiff = getStat(shooter, 'penalties', 'tir', 75) * shooterPosMult - defEval.gkSave;
        goalProb = clamp(CONFIG.baseGoalProb.PENALTI + penDiff * 0.0055, 0.60, 0.94);
        saveProb = clamp(CONFIG.baseSaveProb.PENALTI - penDiff * 0.0035, 0.05, 0.28);
      } else {
        let attackPower = 0;
        let defendPower = 0;

        // Factores tácticos situacionales (piedra-papel-tijera)
        const lowBlockDef = clamp(0.5 - defTac.defLine, 0, 0.5) * 2; // 0..1 si el rival defiende muy atrás
        const highLineDef = clamp(defTac.defLine - 0.5, 0, 0.5) * 2; // 0..1 si el rival defiende muy adelantado

        if (playType === 'CORNER' || playType === 'CENTRO_ALTO') {
          // Calidad del centro + potencial aéreo del rematador
          const crossQualityBonus = (attEval.crosserQuality - 82) * 0.30;
          const aerialExposureBonus = lowBlockDef * CONFIG.lowBlockAerialExposure;
          const cornerBonus = playType === 'CENTRO_ALTO' ? 3.5 : 0; // centro en juego es más claro que córner
          attackPower =
            getAerialRating(shooter) * fatigue * shooterPosMult +
            crossQualityBonus +
            aerialExposureBonus +
            cornerBonus;
          defendPower = defEval.aerialDef * 0.60 + defEval.gkSave * 0.40;
        } else if (playType === 'CONTRA') {
          // Línea alta + presión rival dejan mucho espacio a la espalda (salvo que los DFC sean muy rápidos)
          const paceMitigation = clamp((defEval.defPace - 78) * 0.28, -2, 6);
          const spaceBonus =
            (defTac.defLine - 0.5) * CONFIG.highLineContraSpace +
            defTac.press * 3.5 +
            (attTac.directness - 0.5) * 4.0 -
            highLineDef * paceMitigation;
          attackPower =
            (getStat(shooter, 'sprintSpeed', 'rit', 75) * 0.55 + getStat(shooter, 'finishing', 'tir', 75) * 0.45) *
              fatigue *
              shooterPosMult +
            spaceBonus;
          defendPower = defEval.defense * 0.44 + defEval.gkSave * 0.56;
        } else if (playType === 'BANDA') {
          const widthSynergy = (attTac.width - 0.5) * 3.5;
          attackPower =
            (getStat(shooter, 'finishing', 'tir', 75) * 0.62 +
              getStat(shooter, 'sprintSpeed', 'rit', 75) * 0.28 +
              getStat(shooter, 'dribbling', 'reg', 75) * 0.10) *
              fatigue *
              shooterPosMult +
            widthSynergy;
          defendPower =
            defEval.defense * 0.50 + defEval.gkSave * 0.50 + lowBlockDef * CONFIG.lowBlockBandDefBonus;
        } else {
          // CENTRO: el bloque bajo cierra espacios interiores; tiki-taka con mucho pase filtra mejor
          const assocBonus = (attTac.possession - 0.5) * 2.5;
          attackPower =
            (getStat(shooter, 'finishing', 'tir', 75) * 0.68 + getStat(shooter, 'dribbling', 'reg', 75) * 0.32) *
              fatigue *
              shooterPosMult +
            assocBonus;
          defendPower =
            defEval.defense * 0.48 + defEval.gkSave * 0.52 + lowBlockDef * CONFIG.lowBlockCentralDefBonus;
        }

        const diff = attackPower - defendPower;
        goalProb = clamp(goalProb + diff * CONFIG.goalDiffSlope, CONFIG.goalProbMin, CONFIG.goalProbMax);
        saveProb = clamp(saveProb - diff * 0.004, CONFIG.saveProbMin, CONFIG.saveProbMax);
      }

      const outcome = Math.random();
      const scoreBefore1 = score1;
      const scoreBefore2 = score2;
      const strikeDetail = pickStrikeDetail(shooter, playType);
      const gk = defEval.gk;
      const fatigueCtx = {
        shooter: getFatiguePct(shooter, minute, attTac.press),
        ...(assister ? { assist: getFatiguePct(assister, minute, attTac.press) } : {}),
        gk: getFatiguePct(gk, minute, defTac.press)
      };
      const basePlayContext = {
        attackingTeam: attName,
        defendingTeam: defName,
        scoreBefore1,
        scoreBefore2,
        gkId: gk.id,
        gkName: gk.name,
        ...(assister ? { assistId: assister.id, assistName: assister.name } : {}),
        strikeDetail,
        manDown: { team1: sentOff1.size, team2: sentOff2.size },
        fatiguePct: fatigueCtx,
        ...(playType === 'PENALTI' ? { penaltyPhase: 'RESULTADO' } : {})
      };

      if (playType === 'PENALTI') {
        matchScript.push({
          minute,
          type: 'PENALTI',
          playType: 'PENALTI',
          team: attName,
          actorId: shooter.id,
          actorName: shooter.name,
          score1: scoreBefore1,
          score2: scoreBefore2,
          text: `¡PENALTI a favor de ${attName}! ${shooter.name} toma el balón y se prepara para lanzar desde los once metros ante ${gk.name}.`,
          context: {
            ...basePlayContext,
            penaltyPhase: 'AVISO'
          }
        });
      }

      attStats.shots.total += 1;

      if (outcome < goalProb) {
        attStats.shots.on += 1;
        attStats.goals += 1;
        if (isTeam1Attacking) score1 += 1;
        else score2 += 1;

        recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;

        let text = `¡GOOOL de ${shooter.name}! (${attName})`;
        if (playType === 'PENALTI') {
          text = `¡GOOOL de penalti de ${shooter.name} para ${attName}!`;
        } else if (playType === 'CORNER') {
          text = `¡GOOOL de ${shooter.name}! Cabezazo a la salida del córner${assister ? ` botado por ${assister.name}` : ''}.`;
        } else if (playType === 'CENTRO_ALTO') {
          text = `¡GOOOL de ${shooter.name}! Cabezazo tras un centro al área${assister ? ` de ${assister.name}` : ''}.`;
        } else if (playType === 'CONTRA') {
          text = `¡GOOOL de ${shooter.name} al contragolpe${assister ? ` tras pase de ${assister.name}` : ''}!`;
        } else if (playType === 'BANDA') {
          text = `¡GOOOL de ${shooter.name}! Define tras jugada por banda${assister ? ` con asistencia de ${assister.name}` : ''}.`;
        } else if (assister) {
          text = `¡GOOOL de ${shooter.name} tras asistencia de ${assister.name}!`;
        }

        matchScript.push({
          minute,
          type: 'GOL',
          playType,
          team: attName,
          actorId: shooter.id,
          actorName: shooter.name,
          assistId: assister ? assister.id : null,
          assistName: assister ? assister.name : null,
          score1,
          score2,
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
            : `¡PARADÓN de ${gk.name}! Salva a ${defName} tras un remate de ${shooter.name}.`;

        matchScript.push({
          minute,
          type: 'PARADON',
          playType,
          team: defName,
          actorId: gk.id,
          actorName: gk.name,
          shooterId: shooter.id,
          shooterName: shooter.name,
          score1,
          score2,
          text,
          context: basePlayContext
        });
      } else {
        attStats.shots.off += 1;
        recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;

        const text =
          playType === 'PENALTI'
            ? `¡FUERA! ${shooter.name} falla el penalti para ${attName}.`
            : playType === 'CORNER' || playType === 'CENTRO_ALTO'
            ? `Remate de cabeza de ${shooter.name} (${attName}) que sale rozando el larguero.`
            : `Ocasión clara de ${shooter.name} (${attName}), pero su disparo se marcha fuera.`;

        matchScript.push({
          minute,
          type: 'OCASION',
          playType,
          team: attName,
          actorId: shooter.id,
          actorName: shooter.name,
          assistId: assister ? assister.id : null,
          assistName: assister ? assister.name : null,
          score1,
          score2,
          text,
          context: basePlayContext
        });
      }
    }

    // Posesión final coherente con el control, la táctica y el volumen real de ataques
    const baseEval1 = evaluateTeam(team1, 30, new Set(), tac1);
    const baseEval2 = evaluateTeam(team2, 30, new Set(), tac2);
    const totalAtk = Math.max(1, attacks1 + attacks2);
    const atkShareDiff = (attacks1 / totalAtk - 0.5) * 20;
    const tacticPossBias =
      (tac1.possession - tac2.possession) * 18 -
      (tac1.directness - tac2.directness) * 7 +
      (tac1.defLine - tac2.defLine) * 5;
    const possDiff = (baseEval1.control - baseEval2.control) * 0.45 + tacticPossBias + atkShareDiff * 0.5;
    const possession1 = Math.round(clamp(50 + possDiff + rand(-3, 3), 26, 74));
    stats.team1.possession = possession1;
    stats.team2.possession = 100 - possession1;

    return res.json({
      score1,
      score2,
      tacticsApplied: {
        team1: tac1,
        team2: tac2
      },
      tacticsText: {
        team1: team1.tactic || '',
        team2: team2.tactic || ''
      },
      formations: {
        team1: team1.formation || '',
        team2: team2.formation || ''
      },
      playersById,
      matchScript,
      stats
    });
  } catch (error) {
    console.error('Error en la simulación:', error);
    return res.status(500).json({
      error: 'Error interno al simular el partido',
      details: error.message
    });
  }
});

app.post('/tacticas', async (req, res) => {
  try {
    const tactic1 = String(req.body?.tactic1 || 'Equilibrado').trim();
    const tactic2 = String(req.body?.tactic2 || 'Equilibrado').trim();

    const prompt = `Convierte estas dos tácticas de fútbol en un objeto JSON estricto con 7 diales numéricos entre 0 y 1 para cada equipo:
{"team1":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"team2":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5}}
Táctica Equipo 1 (Local): "${tactic1}"
Táctica Equipo 2 (Visitante): "${tactic2}"
Responde SOLO con el JSON sin markdown.`;

    const { parsed, model } = await callGeminiJSON(prompt);
    return res.json({
      team1: normalizeTactics(parsed.team1),
      team2: normalizeTactics(parsed.team2),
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
    (tac1.possession - tac2.possession) * 18 -
    (tac1.directness - tac2.directness) * 7 +
    (tac1.defLine - tac2.defLine) * 5;
  const possDiff = (baseEval1.control - baseEval2.control) * 0.45 + tacticPossBias + atkShareDiff * 0.5;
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
      bench: match.team1.bench
    },
    team2: {
      name: match.team2.name,
      formation: match.team2.formation,
      tactic: match.team2.tactic,
      tactics: match.team2.tactics,
      subsLeft: match.team2.subsLeft,
      players: match.team2.players,
      bench: match.team2.bench
    },
    stats: match.stats,
    playersById: match.playersById,
    matchScript: match.matchScript
  };
}

function simulateLiveSlot(match) {
  const slot = match.timeline[match.cursor];
  match.cursor += 1;
  if (!slot) return [];

  const minute = Math.max(match.minute, slot.minute);
  match.minute = minute;

  const team1 = match.team1;
  const team2 = match.team2;
  const name1 = team1.name;
  const name2 = team2.name;
  const tac1 = team1.tactics;
  const tac2 = team2.tactics;

  const ev1 = evaluateTeam(team1, minute, match.sentOff1, tac1, match.entryMinutes1);
  const ev2 = evaluateTeam(team2, minute, match.sentOff2, tac2, match.entryMinutes2);
  const generated = [];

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

    const fouler = pickFouler(cardTeam.players, cardSentOff);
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
    const possAttackBonus1 = (tac1.possession - 0.5) * 3.0 * clamp((ev1.control - 75) / 18, 0.2, 1.3);
    const possAttackBonus2 = (tac2.possession - 0.5) * 3.0 * clamp((ev2.control - 75) / 18, 0.2, 1.3);

    const atkScore1 = ev1.control * (1 - widthBlend1) + ev1.wingThreat * widthBlend1 + pressEffect1 + possAttackBonus1;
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
    const attEval = isTeam1Attacking ? ev1 : ev2;
    const defEval = isTeam1Attacking ? ev2 : ev1;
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

    const playType = pickPlayType(attTac, defTac);
    if (playType === 'CORNER') attStats.corners += 1;

    const shooter = pickShooter(attTeam.players, playType, recentActors, attSentOff);
    const assister = pickAssister(attTeam.players, shooter, playType, attSentOff);
    const fatigue = getFatigueMultiplier(shooter, minute, attTac.press, attEntries[shooter.id] || 0);
    const shooterPosMult = getPositionMultiplier(shooter);

    let goalProb = CONFIG.baseGoalProb[playType] ?? 0.21;
    let saveProb = CONFIG.baseSaveProb[playType] ?? 0.35;

    if (playType === 'PENALTI') {
      const penDiff = getStat(shooter, 'penalties', 'tir', 75) * shooterPosMult - defEval.gkSave;
      goalProb = clamp(CONFIG.baseGoalProb.PENALTI + penDiff * 0.0055, 0.60, 0.94);
      saveProb = clamp(CONFIG.baseSaveProb.PENALTI - penDiff * 0.0035, 0.05, 0.28);
    } else {
      let attackPower = 0;
      let defendPower = 0;
      const lowBlockDef = clamp(0.5 - defTac.defLine, 0, 0.5) * 2;
      const highLineDef = clamp(defTac.defLine - 0.5, 0, 0.5) * 2;

      if (playType === 'CORNER' || playType === 'CENTRO_ALTO') {
        const crossQualityBonus = (attEval.crosserQuality - 82) * 0.30;
        const aerialExposureBonus = lowBlockDef * CONFIG.lowBlockAerialExposure;
        const cornerBonus = playType === 'CENTRO_ALTO' ? 3.5 : 0;
        attackPower =
          getAerialRating(shooter) * fatigue * shooterPosMult +
          crossQualityBonus +
          aerialExposureBonus +
          cornerBonus;
        defendPower = defEval.aerialDef * 0.60 + defEval.gkSave * 0.40;
      } else if (playType === 'CONTRA') {
        const paceMitigation = clamp((defEval.defPace - 78) * 0.28, -2, 6);
        const spaceBonus =
          (defTac.defLine - 0.5) * CONFIG.highLineContraSpace +
          defTac.press * 3.5 +
          (attTac.directness - 0.5) * 4.0 -
          highLineDef * paceMitigation;
        attackPower =
          (getStat(shooter, 'sprintSpeed', 'rit', 75) * 0.55 + getStat(shooter, 'finishing', 'tir', 75) * 0.45) *
            fatigue *
            shooterPosMult +
          spaceBonus;
        defendPower = defEval.defense * 0.44 + defEval.gkSave * 0.56;
      } else if (playType === 'BANDA') {
        const widthSynergy = (attTac.width - 0.5) * 3.5;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * 0.62 +
            getStat(shooter, 'sprintSpeed', 'rit', 75) * 0.28 +
            getStat(shooter, 'dribbling', 'reg', 75) * 0.10) *
            fatigue *
            shooterPosMult +
          widthSynergy;
        defendPower = defEval.defense * 0.50 + defEval.gkSave * 0.50 + lowBlockDef * CONFIG.lowBlockBandDefBonus;
      } else {
        const assocBonus = (attTac.possession - 0.5) * 2.5;
        attackPower =
          (getStat(shooter, 'finishing', 'tir', 75) * 0.68 + getStat(shooter, 'dribbling', 'reg', 75) * 0.32) *
            fatigue *
            shooterPosMult +
          assocBonus;
        defendPower = defEval.defense * 0.48 + defEval.gkSave * 0.52 + lowBlockDef * CONFIG.lowBlockCentralDefBonus;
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
      strikeDetail,
      manDown: { team1: match.sentOff1.size, team2: match.sentOff2.size },
      fatiguePct: fatigueCtx,
      ...(playType === 'PENALTI' ? { penaltyPhase: 'RESULTADO' } : {})
    };

    if (playType === 'PENALTI') {
      generated.push({
        minute,
        type: 'PENALTI',
        playType: 'PENALTI',
        team: attName,
        actorId: shooter.id,
        actorName: shooter.name,
        score1: scoreBefore1,
        score2: scoreBefore2,
        text: `¡PENALTI a favor de ${attName}! ${shooter.name} toma el balón y se prepara para lanzar desde los once metros ante ${gk.name}.`,
        context: { ...basePlayContext, penaltyPhase: 'AVISO' }
      });
    }

    attStats.shots.total += 1;

    if (outcome < goalProb) {
      attStats.shots.on += 1;
      attStats.goals += 1;
      if (isTeam1Attacking) match.score1 += 1;
      else match.score2 += 1;
      recentActors[shooter.id] = (recentActors[shooter.id] || 0) + 1;

      let text = `¡GOOOL de ${shooter.name}! (${attName})`;
      if (playType === 'PENALTI') text = `¡GOOOL de penalti de ${shooter.name} para ${attName}!`;
      else if (playType === 'CORNER') text = `¡GOOOL de ${shooter.name}! Cabezazo a la salida del córner${assister ? ` botado por ${assister.name}` : ''}.`;
      else if (playType === 'CENTRO_ALTO') text = `¡GOOOL de ${shooter.name}! Cabezazo tras un centro al área${assister ? ` de ${assister.name}` : ''}.`;
      else if (playType === 'CONTRA') text = `¡GOOOL de ${shooter.name} al contragolpe${assister ? ` tras pase de ${assister.name}` : ''}!`;
      else if (playType === 'BANDA') text = `¡GOOOL de ${shooter.name}! Define tras jugada por banda${assister ? ` con asistencia de ${assister.name}` : ''}.`;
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
          : playType === 'CORNER' || playType === 'CENTRO_ALTO'
          ? `Remate de cabeza de ${shooter.name} (${attName}) que sale rozando el larguero.`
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
  if (match.cursor >= match.timeline.length) {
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
        players: starters1,
        bench: bench1,
        subsLeft: Math.min(3, bench1.length || 3)
      },
      team2: {
        name: name2,
        formation: team2.formation || '4-3-3',
        tactic: team2.tactic || '',
        tactics: tac2,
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
    const { matchId, teamNum, orderText } = req.body || {};
    const match = liveMatches.get(matchId);
    if (!match) {
      return res.status(404).json({ error: 'Partido en vivo no encontrado (reinicia el partido).' });
    }
    if (match.finished) {
      return res.status(400).json({ error: 'El partido ya ha finalizado.' });
    }
    const cleanOrder = String(orderText || '').trim();
    if (!cleanOrder) {
      return res.status(400).json({ error: 'Escribe una orden táctica o sustitución.' });
    }

    const isTeam1 = Number(teamNum) === 1;
    const team = isTeam1 ? match.team1 : match.team2;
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

    const prompt = `Eres el asistente táctico de ${team.name} en el minuto ${match.minute}' (marcador ${match.score1}-${match.score2}).
El entrenador acaba de dar esta orden en vivo: "${cleanOrder}"

ESTADO ACTUAL DEL EQUIPO:
- Formación actual: "${team.formation}" (formaciones válidas: ${JSON.stringify(Object.keys(FORMATION_ROLES))})
- Diales actuales (0 a 1): ${JSON.stringify(team.tactics)}
- Cambios restantes: ${team.subsLeft}
- Jugadores en el campo: ${JSON.stringify(onPitchList)}
- Banquillo disponible: ${JSON.stringify(benchList)}

INSTRUCCIONES:
1. Ajusta los 7 diales ("possession", "directness", "width", "crosses", "press", "defLine", "aggression") entre 0 y 1 partiendo de los actuales y aplicando la orden del entrenador.
2. Si pide cambiar de formación, devuelve "formation" con una de las válidas; si no, pon null.
3. SUSTITUCIONES: Si el entrenador pide sustituir, cambiar, meter o sacar a un jugador (ej.: "saca a Pelé y mete a Cristiano", "mete a X por Y"), DEBES incluir {"outId":"<id>","inId":"<id>"} en "substitutions" usando los "id" exactos de campo (no expulsados) y banquillo. Si NO pide cambios de jugadores (solo táctica o esquema como "pasa a 5-4-1", "muy defensivo"), devuelve "substitutions": [].
4. CAMBIOS DE POSICIÓN EN EL CAMPO: Si pide intercambiar o mover de sitio a dos jugadores que YA están en el campo (ej.: "intercambia de banda a Best y Figo", "cambia de posición a X y Y"), devuelve {"idA":"<id>","idB":"<id>"} en "swaps" usando sus "id" exactos. Si no, devuelve "swaps": [].
5. Escribe en "summary" una frase breve y clara en español resumiendo lo aplicado.

Responde ÚNICAMENTE con JSON válido:
{"tactics":{"possession":0.5,"directness":0.5,"width":0.5,"crosses":0.5,"press":0.5,"defLine":0.5,"aggression":0.5},"formation":null,"substitutions":[],"swaps":[],"summary":"..."}`;

    const { parsed, model } = await callGeminiJSON(prompt, { temperature: 0.25, maxOutputTokens: 600 });

    team.tactics = normalizeTactics(parsed.tactics || team.tactics);
    team.tactic = cleanOrder;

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
    if (match.finished || match.cursor >= match.timeline.length) {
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

app.post('/partido/vineta', async (req, res) => {
  try {
    const { matchId, eventIndex, event: clientEvent, playersById: clientPlayers } = req.body || {};
    const match = matchId ? liveMatches.get(matchId) : null;

    const event = (match && Number.isInteger(eventIndex) && match.matchScript[eventIndex])
      ? match.matchScript[eventIndex]
      : clientEvent;

    if (!event) {
      return res.status(404).json({ error: 'Jugada no encontrada para generar la viñeta.' });
    }

    const allowedTypes = new Set(['GOL', 'PARADON', 'OCASION', 'PENALTI']);
    if (!allowedTypes.has(event.type)) {
      return res.status(400).json({ error: 'Solo se pueden generar viñetas de jugadas de ataque clave (ocasión, gol o parada).' });
    }

    if (match && Number.isInteger(eventIndex)) {
      match.vignettes = match.vignettes || {};
      const cached = match.vignettes[eventIndex];
      if (cached) {
        return res.json({ ...cached, cached: true });
      }
    }

    const playersById = match?.playersById || clientPlayers || {};
    const team1Name = match?.team1?.name || 'Equipo 1';
    const team2Name = match?.team2?.name || 'Equipo 2';
    const prompt = buildVignettePrompt({ event, playersById, team1Name, team2Name });

    const { imageDataUrl, model } = await callGeminiImage(prompt, { aspectRatio: '16:9' });
    const result = { imageDataUrl, model };

    if (match && Number.isInteger(eventIndex)) {
      match.vignettes[eventIndex] = result;
    }

    return res.json(result);
  } catch (error) {
    console.error('Error en /partido/vineta:', error);
    return res.status(502).json({ error: error.message || 'No se pudo generar la viñeta con Gemini' });
  }
});

app.get('/', (req, res) => {
  res.send('Servidor de simulación DUELS activo en http://localhost:3000');
});

app.listen(PORT, () => {
  console.log(`🚀 Motor DUELS dinámico escuchando en http://localhost:${PORT}`);
});
