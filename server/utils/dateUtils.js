'use strict';

const config = require('../config');
const TZ = config.timezone;

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const WEEKDAY_NAMES_PT = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

// Converte uma Date (instante UTC) para as partes de calendário no fuso configurado.
function toZonedParts(date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    parts[p.type] = p.value;
  }
  // hour pode vir "24" em alguns runtimes para meia-noite; normaliza para 0
  let hour = parseInt(parts.hour, 10);
  if (hour === 24) hour = 0;
  return {
    year: parseInt(parts.year, 10),
    month: parseInt(parts.month, 10),
    day: parseInt(parts.day, 10),
    hour,
    minute: parseInt(parts.minute, 10),
    second: parseInt(parts.second, 10),
    weekday: WEEKDAY_MAP[parts.weekday],
  };
}

// Chave de data local (YYYY-MM-DD) no fuso configurado, usada para agrupar registros por dia.
function localDateKey(date) {
  const p = toZonedParts(date);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function localTimeStr(date) {
  const p = toZonedParts(date);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function localDateTimeBR(date) {
  const p = toZonedParts(date);
  return `${String(p.day).padStart(2, '0')}/${String(p.month).padStart(2, '0')}/${p.year} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

function localDateBR(dateKey) {
  const [y, m, d] = dateKey.split('-');
  return `${d}/${m}/${y}`;
}

function weekdayName(weekdayIndex) {
  return WEEKDAY_NAMES_PT[weekdayIndex];
}

function parseHHMM(str) {
  const [h, m] = String(str || '0:0').split(':').map((n) => parseInt(n, 10) || 0);
  return h * 60 + m;
}

// Gera a lista de chaves de data (YYYY-MM-DD) entre duas datas, inclusive.
function dateKeyRange(startKey, endKey) {
  const keys = [];
  let [y, m, d] = startKey.split('-').map(Number);
  const cursor = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)); // meio-dia UTC evita problemas de DST
  const [ey, em, ed] = endKey.split('-').map(Number);
  const end = new Date(Date.UTC(ey, em - 1, ed, 12, 0, 0));
  while (cursor <= end) {
    const key = `${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}-${String(cursor.getUTCDate()).padStart(2, '0')}`;
    keys.push(key);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return keys;
}

function weekdayOfDateKey(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  // meio-dia UTC para evitar problemas de fuso na leitura do dia da semana
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.getUTCDay();
}

function minutesDiff(dateA, dateB) {
  return Math.round((dateB.getTime() - dateA.getTime()) / 60000);
}

// Diferença em dias corridos entre duas chaves de data (YYYY-MM-DD), podendo ser
// negativa se keyB for anterior a keyA. Usa meio-dia UTC (como dateKeyRange) para
// não ser afetado por fuso/horário de verão. Usado pela escala 12x36, onde o dia
// de trabalho é definido pela paridade dos dias desde uma data de referência.
function diasEntreDateKeys(keyA, keyB) {
  const [ay, am, ad] = keyA.split('-').map(Number);
  const [by, bm, bd] = keyB.split('-').map(Number);
  const dtA = Date.UTC(ay, am - 1, ad, 12, 0, 0);
  const dtB = Date.UTC(by, bm - 1, bd, 12, 0, 0);
  return Math.round((dtB - dtA) / 86400000);
}

// Minutos entre dois horários HH:MM, considerando que o intervalo pode virar
// a meia-noite (ex.: plantão das 19:00 às 07:00) — nesse caso soma 24h ao
// resultado em vez de dar um valor negativo.
function spanMinutosEntreHorarios(entradaHHMM, saidaHHMM) {
  const entradaMin = parseHHMM(entradaHHMM);
  const saidaMin = parseHHMM(saidaHHMM);
  let span = saidaMin - entradaMin;
  if (span <= 0) span += 24 * 60;
  return span;
}

// Carga horária esperada de um dia: tempo total entre entrada e saída, menos
// o almoço esperado (nunca negativa). Usada para que a carga diária seja
// sempre calculada automaticamente a partir do horário + almoço, em vez de
// depender de o administrador digitar esse número manualmente (fonte comum
// de erro — ex.: 08h-18h com 1h de almoço é 9h de carga, não 10h).
function calcularCargaEsperadaMinutos(entradaHHMM, saidaHHMM, almocoMin) {
  const span = spanMinutosEntreHorarios(entradaHHMM, saidaHHMM);
  const almoco = Math.max(0, Math.round(Number(almocoMin) || 0));
  return Math.max(0, span - almoco);
}

// Soma (ou subtrai, com n negativo) dias corridos a uma chave de data
// (YYYY-MM-DD), retornando a nova chave — usado pelo revezamento de sábado
// (ex.: achar o sábado anterior a uma segunda-feira, dataKey + (-2)).
function addDiasDateKey(dateKey, n) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  dt.setUTCDate(dt.getUTCDate() + n);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function minutesToHoursLabel(totalMinutes) {
  const sign = totalMinutes < 0 ? '-' : '';
  const abs = Math.abs(totalMinutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${h}h${String(m).padStart(2, '0')}`;
}

module.exports = {
  TZ,
  toZonedParts,
  localDateKey,
  localTimeStr,
  localDateTimeBR,
  localDateBR,
  weekdayName,
  parseHHMM,
  dateKeyRange,
  weekdayOfDateKey,
  minutesDiff,
  diasEntreDateKeys,
  addDiasDateKey,
  minutesToHoursLabel,
  spanMinutosEntreHorarios,
  calcularCargaEsperadaMinutos,
};
