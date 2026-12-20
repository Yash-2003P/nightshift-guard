/**
 * The referee: Consensus Entropy over pairwise grapheme distances, plus hard rejects for invalid
 * graphemes, off-script text, repetition, length-spread layout mismatch, engine disagreement and
 * abstentions. Decides accept / hard_case / reject with reason codes; never rewrites text.
 */
import {
  checkGraphemeValidity,
  detectMatraClip,
  detectRepetition,
  devanagariScriptRatio,
  graphemeDistanceRatio
} from "./devanagari.mjs";

export const DECISIONS = { ACCEPT: "accept", HARD_CASE: "hard_case", REJECT: "reject" };

const ENTROPY_BUCKETS = 4;

const activeResults = (results) => results.filter((result) => !result.abstained && String(result.text ?? "").trim().length > 0);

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
 * Judge one page's engine results. `results` is a list of `{ engine, text, abstained?, layoutF1? }`.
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
  const reasonCodes = new Set();
  const active = activeResults(results);
  if (results.length === 0 || active.length === 0) reasonCodes.add("empty");
  if (results.some((result) => result.abstained)) reasonCodes.add("abstained");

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

  const consensus = texts.length === 0 ? "" : texts.reduce((a, b) => (b.length >= a.length ? b : a));
  const scriptRatio = devanagariScriptRatio(consensus);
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
      activeEngines: active.length,
      maxPairwiseDistance: maxDistance,
      consensusEntropy: consensusEntropy(distances),
      lengthRatioSpread: spread,
      scriptRatio
    }
  };
}
