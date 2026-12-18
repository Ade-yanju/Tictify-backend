/* Custom registration questions an organizer attaches to an event, and
   validation of a guest's answers. Shared by public checkout and private
   invitation registration so both enforce exactly the same rules. */

export const QUESTION_TYPES = ["text", "textarea", "select"];

/* Ready-made set matching THE WRAP '26 brief. Organizers can load it in
   one click and then edit it. Name / email / phone are core fields and
   are always collected, so they are not repeated here. */
export const WRAP_PRESET = [
  { key: "meal", label: "Meal preference", type: "select", options: ["Breakfast", "Lunch", "Neither"], required: true },
  { key: "arrival", label: "Expected arrival period", type: "select", options: ["Morning", "Afternoon", "Evening"], required: true },
  { key: "grills", label: "Will you attend the evening live grills?", type: "select", options: ["Yes", "No", "Undecided"], required: true },
  { key: "allergies", label: "Food allergies or dietary requirements", type: "textarea", options: [], required: false },
];

function slugKey(label, index) {
  const base = String(label || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);
  return base || `q${index + 1}`;
}

/* Clean organizer input. Returns { questions } or { error }. */
export function sanitizeQuestions(input) {
  if (input == null) return { questions: [] };
  if (!Array.isArray(input)) return { error: "Registration questions must be a list" };
  if (input.length > 20) return { error: "Use 20 registration questions or fewer" };

  const seen = new Set();
  const questions = [];
  for (const [index, raw] of input.entries()) {
    const label = String(raw?.label || "").trim().slice(0, 160);
    if (!label) return { error: `Question ${index + 1} needs a label` };
    const type = QUESTION_TYPES.includes(raw?.type) ? raw.type : "text";
    let key = String(raw?.key || "").trim().slice(0, 30) || slugKey(label, index);
    if (!/^[a-z0-9_]+$/i.test(key)) key = slugKey(label, index);
    while (seen.has(key)) key = `${key}_${index + 1}`;
    seen.add(key);

    const options = type === "select"
      ? [...new Set((Array.isArray(raw?.options) ? raw.options : String(raw?.options || "").split(","))
          .map((o) => String(o).trim().slice(0, 80))
          .filter(Boolean))].slice(0, 20)
      : [];
    if (type === "select" && options.length < 2) {
      return { error: `"${label}" needs at least two choices` };
    }
    questions.push({ key, label, type, options, required: Boolean(raw?.required) });
  }
  return { questions };
}

/* Validate a guest's answers against the event's questions.
   `answers` may be an object { key: value } or an array [{ key, value }].
   Returns { answers: [{ key, label, value }] } or { error }. */
export function validateAnswers(questions = [], answers) {
  const map = new Map();
  if (Array.isArray(answers)) {
    for (const a of answers) if (a?.key) map.set(String(a.key), a.value);
  } else if (answers && typeof answers === "object") {
    for (const [k, v] of Object.entries(answers)) map.set(k, v);
  }

  const out = [];
  for (const q of questions) {
    const value = String(map.get(q.key) ?? "").trim().slice(0, q.type === "textarea" ? 1000 : 200);
    if (!value) {
      if (q.required) return { error: `Please answer: ${q.label}` };
      continue;
    }
    if (q.type === "select" && !q.options.includes(value)) {
      return { error: `Choose a valid option for: ${q.label}` };
    }
    out.push({ key: q.key, label: q.label, value });
  }
  return { answers: out };
}

export function normalizePhone(raw) {
  const text = String(raw || "").trim();
  const digits = text.replace(/[^\d+]/g, "");
  return /^\+?\d{7,15}$/.test(digits) ? digits : "";
}

export function normalizeEmail(raw) {
  const email = String(raw || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
