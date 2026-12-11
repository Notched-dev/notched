/**
 * Reads the JSON object a model was asked for. Strict JSON first; a model that wraps the object in a ```json fence or a
 * line of prose (seen from deepseek-v4-pro through Notched Hosted on 2026-12-11) still counts, because the object
 * itself is then checked against the same schema as before. Anything else is not an answer: `undefined`.
 */
export function parseAnswerJson(answer: string): unknown {
  const attempts = [answer.trim()];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(answer);
  if (fenced?.[1]) attempts.push(fenced[1].trim());
  const start = answer.indexOf("{");
  const end = answer.lastIndexOf("}");
  if (start >= 0 && end > start) attempts.push(answer.slice(start, end + 1));
  for (const text of attempts) {
    try { return JSON.parse(text); } catch { /* try the next reading */ }
  }
  return undefined;
}
