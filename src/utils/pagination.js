/* Server-side pagination for list endpoints.
   ?page=1&perPage=10  →  { page, perPage, skip }
   Responses use { entries, meta: { total, page, perPage, pageCount } }. */

export function readPage(query = {}, { defaultPerPage = 10, maxPerPage = 100 } = {}) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const perPage = Math.min(
    maxPerPage,
    Math.max(1, Number.parseInt(query.perPage, 10) || defaultPerPage),
  );
  return { page, perPage, skip: (page - 1) * perPage };
}

export function pageMeta(total, { page, perPage }) {
  return { total, page, perPage, pageCount: Math.max(1, Math.ceil(total / perPage)) };
}

/* Run a Mongoose query and its count together and return one page. */
export async function paginate(Model, filter, { page, perPage, skip }, { sort = { createdAt: -1 }, select, map } = {}) {
  const [rows, total] = await Promise.all([
    Model.find(filter).sort(sort).skip(skip).limit(perPage).select(select).lean(),
    Model.countDocuments(filter),
  ]);
  return { entries: map ? rows.map(map) : rows, meta: pageMeta(total, { page, perPage }) };
}
