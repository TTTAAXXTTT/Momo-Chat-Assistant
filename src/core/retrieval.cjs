function grams(text) {
  const counts = new Map();
  for (const run of String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i++) {
      const gram = chars[i] + chars[i + 1];
      counts.set(gram, (counts.get(gram) || 0) + 1);
    }
  }
  return counts;
}
function cosine(a, b) {
  let numerator = 0;
  for (const [gram, value] of a) numerator += value * (b.get(gram) || 0);
  const norm = vector => Math.sqrt([...vector.values()].reduce((sum, v) => sum + v * v, 0));
  return numerator && numerator / (norm(a) * norm(b));
}
function rank(rows, query, toText, limit) {
  const terms = grams(query);
  return rows.map(row => ({ row, score: cosine(terms, grams(toText(row))) }))
    .sort((a, b) => b.score - a.score).slice(0, limit);
}
function findKnowledge(rows, query) {
  return rank(rows, query, row => [...row.tags, row.applies, row.name].join(' '), 3)
    .filter(({ score }) => score > 0).map(({ row }) => row);
}
function findMemories(rows, query) {
  return rank(rows, query, row => `${row.label} ${row.value} ${row.quote}`, 12)
    .map(({ row }) => row);
}
module.exports = { findKnowledge, findMemories };
