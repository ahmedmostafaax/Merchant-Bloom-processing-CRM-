// Turning an adapter's documented feed into a request, and the provider's response into rows.
// Every path, parameter and field name here comes from the provider's own documentation, cited on the
// adapter. Where the documentation does not publish something, the feed says so and the result is a
// precise missing list rather than a guessed value.

import { NotConfiguredError, createApiTransport } from './api-transport.js';

/** Merge what the adapter documents with what the operator configured. Configuration wins. */
export function effectiveConfig(adapter, row, dataType, overrides = {}) {
  const feed = adapter.api.feeds?.[dataType] || null;
  const environment = overrides.environment || row?.environment || adapter.api.defaultEnvironment || null;
  const baseUrl = row?.base_url || (environment ? adapter.api.environments?.[environment] : null) || null;
  const pagination = {
    ...(adapter.api.pagination || {}),
    ...(feed?.pagination || {}),
    ...(row?.pagination || {}),
  };
  return {
    environment,
    base_url: baseUrl,
    pagination,
    rate_limit: { ...(adapter.api.rateLimit || {}), ...(row?.rate_limit || {}) },
    feed,
    field_map: { ...(feed?.field_map || {}), ...(row?.field_map || {}) },
    config: row,
  };
}

/** Exactly what is missing before this feed can be called. A list, so the screen can print it. */
export function missingFor(adapter, row, dataType, credential) {
  const eff = effectiveConfig(adapter, row, dataType);
  const missing = [];
  if (!eff.base_url) {
    const documented = Object.keys(adapter.api.environments || {});
    if (documented.length) {
      const asked = eff.environment || adapter.api.defaultEnvironment;
      missing.push(`base URL for the ${asked} environment (the provider publishes ${documented.join(', ')} only)`);
    } else {
      missing.push('base URL (not published by the provider)');
    }
  }
  if (!credential) missing.push(adapter.api.auth?.scheme === 'basic' ? 'username and password' : 'credential');
  if (!eff.feed) missing.push(`a documented ${dataType} endpoint`);
  return missing;
}

function pickPath(object, path) {
  if (!path) return object;
  return String(path).split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), object);
}

/** PayArc nests deposits as data.rows_data[<date>].row_data[]; flatten that without special-casing it. */
function flattenItems(value, flattenKey) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (flattenKey) {
    return Object.values(value).flatMap((entry) => (Array.isArray(entry?.[flattenKey]) ? entry[flattenKey] : []));
  }
  return [value];
}

export function normaliseItems(body, feed) {
  let source;
  if (feed.items_path) source = pickPath(body, feed.items_path);
  else if (Array.isArray(body)) source = body;
  else if (body && typeof body === 'object') {
    // The provider does not document an envelope for this feed: take the one array it returned, and
    // otherwise treat the body as a single record. Nothing is assumed about the wrapper's name.
    const arrays = Object.values(body).filter((value) => Array.isArray(value));
    source = arrays.length === 1 ? arrays[0] : body;
  } else source = body;
  const items = flattenItems(source, feed.flatten);
  return items.map((item) => {
    if (!feed.fields || !feed.fields.length) return { raw: item };
    const row = { raw: item };
    for (const field of feed.fields) {
      row[field] = field.includes('.') ? pickPath(item, field) : item?.[field];
    }
    return row;
  });
}

function pageQuery(feed, pagination, page, cursor) {
  const query = {};
  if (!pagination || pagination.style === 'none' || !pagination.style) return query;
  if (pagination.style === 'page') {
    query[pagination.param || 'page'] = page;
    if (pagination.size_param) query[pagination.size_param] = Number(pagination.page_size || 25);
  }
  if (pagination.style === 'offset') {
    query[pagination.param || 'offset'] = (page - 1) * Number(pagination.page_size || 100);
    if (pagination.size_param) query[pagination.size_param] = Number(pagination.page_size || 100);
  }
  if (pagination.style === 'cursor') {
    if (cursor) query[pagination.param || 'cursor'] = cursor;
    if (pagination.size_param) query[pagination.size_param] = Number(pagination.page_size || 20);
  }
  return query;
}

function nextCursor(body, pagination) {
  const next = pickPath(body, pagination?.next_path);
  return next || null;
}

/**
 * Call one documented feed and return its rows. A page that fails throws: the caller decides whether a
 * partial answer is acceptable, and for money it never is.
 */
export async function fetchFeed({ adapter, row, dataType, credential, params = {}, httpClient, sleep }) {
  const eff = effectiveConfig(adapter, row, dataType, params);
  const missing = missingFor(adapter, row, dataType, credential);
  if (missing.length) throw new NotConfiguredError(missing);
  const feed = eff.feed;
  const client = createApiTransport({ adapter, config: eff, credential, httpClient, sleep, missing: [] });

  const items = [];
  let pages = 0;
  let cursor = null;
  const maxPages = Number(eff.rate_limit.max_pages || 50);
  // A POST (boarding, status) is a single call; a GET paginates only where the provider documents it.
  const paginated = feed.method !== 'POST' && feed.paginated !== false
    && eff.pagination && eff.pagination.style && eff.pagination.style !== 'none';

  for (let page = 1; page <= maxPages; page += 1) {
    const query = {
      ...(feed.params ? Object.fromEntries(feed.params.filter((p) => params[p] !== undefined).map((p) => [p, params[p]])) : {}),
      ...(paginated ? pageQuery(feed, eff.pagination, page, cursor) : {}),
    };
    const body = feed.method === 'GET'
      ? undefined
      : { ...(feed.body || {}), ...(feed.body_from_params ? Object.fromEntries(feed.body_from_params.filter((p) => params[p] !== undefined).map((p) => [p, params[p]])) : {}) };
    const response = await client.request({ method: feed.method || 'GET', path: feed.path, query, body });
    pages += 1;
    items.push(...normaliseItems(response, feed));

    if (!paginated) break;
    const pageItems = normaliseItems(response, feed);
    if (eff.pagination.style === 'cursor') {
      // A cursor page can be shorter than the limit and still have a next page: the cursor decides.
      const next = nextCursor(response, eff.pagination);
      if (!next) break;
      cursor = next;
      continue;
    }
    const pageSize = Number(eff.pagination.page_size || 0);
    if (pageSize && pageItems.length < pageSize) break;
    if (pageItems.length === 0) break;
  }
  return { items, pages };
}

/** The catalogue a screen can print: what is documented, per data type, with its source. */
export function feedCatalogue(adapter) {
  return Object.entries(adapter.api.feeds || {}).map(([dataType, feed]) => ({
    data_type: dataType,
    method: feed.method || 'GET',
    path: feed.path,
    params: feed.params || [],
    paginated: Boolean(feed.pagination || adapter.api.pagination),
    response_fields: feed.fields || [],
    source: feed.source || null,
    note: feed.note || null,
  }));
}
