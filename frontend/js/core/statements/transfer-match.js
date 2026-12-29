// Сопоставление переводов без контрагента со встречными переводами в других
// загруженных выписках (своих счетах в других банках).
//
// Правило: если у «перевода без контрагента» (например, «Перевод через СБП» в
// закрытом счёте ДОМ.РФ или «Пополнение. Система быстрых платежей» в Т-Банке)
// есть встречная операция в выписке другого банка — та же сумма, противоположное
// направление, дата ±1 день, — это перевод между своими счетами. Если пары нет:
// для форматов с unknown_transfers_are_people («перевод через СБП» ДОМ.РФ) —
// это перевод другому человеку, иначе операция остаётся «контрагент не указан».
//
// Пары ищутся как мультимножество: одна встречная операция закрывает только одну
// исходящую (две одинаковые суммы в один день не обе станут «своими»).

const DAY_MS = 86400000;
const AMOUNT_EPS = 0.005;

function dayNumber(dateStr) {
  const t = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isNaN(t) ? null : Math.round(t / DAY_MS);
}

const isTransferLike = (it) => it.base_rule === "own_transfer" || it.base_rule === "transfer";
const needsMatch = (it) => it.base_rule === "transfer";

/**
 * @param {Array<{source:string, date:string, time?:string, direction:string, amount:number,
 *   base_rule:string, people_default?:boolean}>} items — все операции (чужие выписки + текущая)
 * @returns {string[]} итоговые правила в том же порядке
 */
export function resolveTransferRules(items) {
  const list = (items || []).map((it, idx) => ({ ...it, _i: idx }));
  const results = list.map((it) => it.base_rule || "other_expense");
  const peers = list.filter(isTransferLike);
  const pending = list
    .filter(needsMatch)
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      const at = String(a.time || "00:00");
      const bt = String(b.time || "00:00");
      if (at !== bt) return at < bt ? -1 : 1;
      return a._i - b._i;
    });

  const used = new Set(); // индексы уже занятых операций (обе стороны пары)
  for (const x of pending) {
    if (used.has(x._i)) continue;
    const xDay = dayNumber(x.date);
    let best = null;
    for (const y of peers) {
      if (y._i === x._i || used.has(y._i)) continue;
      if (y.source === x.source) continue;
      if (y.direction === x.direction) continue;
      if (Math.abs(Number(y.amount) - Number(x.amount)) > AMOUNT_EPS) continue;
      const yDay = dayNumber(y.date);
      if (xDay === null || yDay === null) continue;
      const dd = Math.abs(yDay - xDay);
      if (dd > 1) continue;
      // свои (уже определённые) операции в приоритете, затем ближайшая дата
      const score = [y.base_rule === "own_transfer" ? 0 : 1, dd, y._i];
      if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && score[1] < best.score[1]) || (score[0] === best.score[0] && score[1] === best.score[1] && score[2] < best.score[2])) {
        best = { y, score };
      }
    }
    if (best) {
      results[x._i] = "own_transfer";
      if (needsMatch(best.y)) results[best.y._i] = "own_transfer";
      used.add(x._i);
      used.add(best.y._i);
    }
  }

  for (const x of pending) {
    if (results[x._i] !== "transfer") continue;
    if (x.people_default) results[x._i] = "transfer_other";
  }
  return results;
}
