/**
 * The referee: medoid consensus over pairwise grapheme distances, plus hard rejects for invalid
 * graphemes, off-script text (per scriptMode), repetition, length-spread layout mismatch, engine
 * disagreement and explicit abstentions. Unconfigured engines (`skipped: true`) are filtered out
 * before scoring and never count as `abstained`. Decides accept / hard_case / reject with reason
 * codes; never rewrites text.
 */
import {
  checkGraphemeValidity,
  detectMatraClip,
  detectRepetition,
  graphemeDistanceRatio,
  scriptRatioFor
} from "./devanagari.mjs";

export const DECISIONS = { ACCEPT: "accept", HARD_CASE: "hard_case", REJECT: "reject" };

const ENTROPY_BUCKETS = 4;

/** Engines that actually scored: skipped (unconfigured) and abstained engines are excluded. */
const activeResults = (results) =>
  results.filter((result) => result.skipped !== true && !result.abstained && String(result.text ?? "").trim().length > 0);

function pairwiseDistances(texts) {
  const distances = [];
  for (let i = 0; i < texts.length; i += 1) {
    for (let j = i + 1; j < texts.length; j += 1) distances.push(graphemeDistanceRatio(texts[i], texts[j]));
  }
  return distances;
}

/** Normalized Shannon entropy (0 = unanimous, 1 = maximally spread) of the pairwise-distance histogram. */
export function consensusEntropy(distances) {
  if (distances.length === 0) return 0;
  const buckets = new Array(ENTROPY_BUCKETS).fill(0);
  for (const distance of distances) buckets[Math.min(Math.floor(distance * ENTROPY_BUCKETS), ENTROPY_BUCKETS - 1)] += 1;
  let entropy = 0;
  for (const count of buckets) {
    if (count === 0) continue;
    const share = count / distances.length;
    entropy -= share * Math.log(share);
  }
  return entropy / Math.log(ENTROPY_BUCKETS);
}

function lengthSpread(texts) {
  const lengths = texts.map((text) => [...text].length);
  const longest = Math.max(...lengths, 0);
  if (longest === 0) return 0;
  return (longest - Math.min(...lengths)) / longest;
}

/**
 * Medoid of the candidate texts: the one minimizing the sum of pairwise grapheme distances to the
 * others. Ties break to the shortest non-empty text (a long hallucinating outlier never wins), then
 * to input order. This replaces the old longest-text consensus.
 */
export function medoidText(texts) {
  const nonEmpty = texts.filter((text) => String(text ?? "").trim().length > 0);
  const pool = nonEmpty.length > 0 ? nonEmpty : [...texts];
  if (pool.length === 0) return "";
  const ranked = pool
    .map((text, index) => ({
      text,
      index,
      cost: pool.reduce((sum, other, otherIndex) => (otherIndex === index ? sum : sum + graphemeDistanceRatio(text, other)), 0)
    }))
    .sort((a, b) => a.cost - b.cost || a.text.length - b.text.length || a.index - b.index);
  return ranked[0].text;
}

/**
 * Judge one page's engine results. `results` is a list of `{ engine, text, abstained?, skipped?, layoutF1? }`.
 * Returns `{ decision, reasonCodes, metrics, consensus }`.
 */
export function refereeResults(results, policy = {}) {
  const limits = {
    agree: policy.maxAgreeEditDistance ?? 0.05,
    hard: policy.hardCaseEditDistance ?? 0.15,
    spread: policy.maxLengthRatioSpread ?? 0.6,
    acceptRatio: policy.devanagariRatioAccept ?? 0.9,
    rejectRatio: policy.devanagariRatioReject ?? 0.1
  };
  const scriptMode = policy.scriptMode ?? "hi";
  const reasonCodes = new Set();
  // Unconfigured engines are filtered BEFORE scoring: they never count as `abstained`.
  const scoring = results.filter((result) => result.skipped !== true);
  const active = activeResults(results);
  if (scoring.length === 0 || active.length === 0) reasonCodes.add("empty");
  if (scoring.some((result) => result.abstained)) reasonCodes.add("abstained");

  for (const result of active) {
    if (!checkGraphemeValidity(result.text).valid) reasonCodes.add("grapheme_valid");
    if (detectRepetition(result.text).repeated) reasonCodes.add("repetition");
    if (detectMatraClip(result.text)) reasonCodes.add("matra_clip");
  }

  const texts = active.map((result) => result.text);
  const spread = lengthSpread(texts);
  if (spread > limits.spread) reasonCodes.add("layout_mismatch");

  const distances = pairwiseDistances(texts);
  const maxDistance = distances.length === 0 ? 0 : Math.max(...distances);
  if (maxDistance > limits.hard) reasonCodes.add("disagreement");

  const consensus = medoidText(texts);
  const scriptRatio = scriptRatioFor(consensus, scriptMode);
  if (consensus.trim().length > 0 && scriptRatio < limits.acceptRatio) reasonCodes.add("script_ratio");

  const hardRejects = ["grapheme_valid", "repetition", "layout_mismatch", "disagreement"].filter((code) => reasonCodes.has(code));
  if (consensus.trim().length > 0 && scriptRatio < limits.rejectRatio) hardRejects.push("script_ratio");

  let decision;
  if (hardRejects.length > 0) decision = DECISIONS.REJECT;
  else if (reasonCodes.size > 0) decision = DECISIONS.HARD_CASE;
  else if (texts.length >= 2 && maxDistance <= limits.agree) decision = DECISIONS.ACCEPT;
  else decision = DECISIONS.HARD_CASE;

  return {
    decision,
    reasonCodes: [...reasonCodes].sort((a, b) => a.localeCompare(b)),
    consensus,
    metrics: {
      engines: results.length,
      scoringEngines: scoring.length,
      activeEngines: active.length,
      maxPairwiseDistance: maxDistance,
      consensusEntropy: consensusEntropy(distances),
      lengthRatioSpread: spread,
      scriptRatio,
      scriptMode
    }
  };
}