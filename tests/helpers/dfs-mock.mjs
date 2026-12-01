// DataForSEO mock answers for the demand.mjs tests: one live task per request,
// the shape of the v3 API (top-level status, tasks[0].status, tasks[0].result).

// A full successful response around `result`, with `cost` at both levels when given.
export function dfsOk({ result, cost, data = {}, path = [] }) {
  const body = {
    version: '0.1.20251001',
    status_code: 20000,
    status_message: 'Ok.',
    time: '0.52 sec.',
    tasks_count: 1,
    tasks_error: 0,
    tasks: [{
      id: '11291200-1234-0367-0000-000000000001',
      status_code: 20000,
      status_message: 'Ok.',
      time: '0.44 sec.',
      result_count: result.length,
      path,
      data,
      result,
    }],
  };
  if (cost !== undefined) {
    body.cost = cost;
    body.tasks[0].cost = cost;
  }
  return { status: 200, body };
}

// A task-level failure DataForSEO still charged `cost` for.
export function dfsTaskError({ code = 40501, message = 'Invalid Field.', cost = 0 } = {}) {
  return {
    status: 200,
    body: {
      version: '0.1', status_code: 20000, status_message: 'Ok.', cost, tasks_count: 1, tasks_error: 1,
      tasks: [{ id: 'x', status_code: code, status_message: message, cost, result_count: 0, result: null }],
    },
  };
}

// One ranked_keywords item as DataForSEO Labs returns it (trimmed to the fields read).
export function rankedItem({ keyword, volume = null, difficulty = null, intent = null, position, url, etv = null }) {
  return {
    se_type: 'google',
    keyword_data: {
      se_type: 'google',
      keyword,
      location_code: 2840,
      language_code: 'en',
      keyword_info: { se_type: 'google', last_updated_time: '2026-11-01 00:00:00 +00:00', competition: null, cpc: null, search_volume: volume },
      keyword_properties: { se_type: 'google', core_keyword: null, keyword_difficulty: difficulty },
      search_intent_info: { se_type: 'google', main_intent: intent, foreign_intent: null },
    },
    ranked_serp_element: {
      se_type: 'google',
      serp_item: { se_type: 'google', type: 'organic', rank_group: position, rank_absolute: position + 1, domain: new URL(url).hostname, url, etv },
    },
  };
}

// An organic SERP (advanced) result: organic items plus one People Also Ask box.
export function serpResult({ keyword, organic = [], paa = [] }) {
  const items = organic.map((o, i) => ({
    type: 'organic', rank_group: i + 1, rank_absolute: i + 1, domain: new URL(o.url).hostname, title: o.title, url: o.url, description: 'snippet',
  }));
  if (paa.length) {
    items.splice(1, 0, {
      type: 'people_also_ask',
      rank_group: 1,
      rank_absolute: 2,
      items: paa.map((p) => ({
        type: 'people_also_ask_element',
        title: p.question,
        expanded_element: p.url ? [{ type: 'people_also_ask_expanded_element', title: 'answer', url: p.url, domain: new URL(p.url).hostname, description: 'answer text' }] : null,
      })),
    });
  }
  return {
    keyword,
    type: 'organic',
    se_domain: 'google.com',
    location_code: 2840,
    language_code: 'en',
    check_url: 'https://www.google.com/search?q=x',
    datetime: '2026-11-29 10:00:00 +00:00',
    item_types: [...new Set(items.map((i) => i.type))],
    se_results_count: 1000000,
    items_count: items.length,
    items,
  };
}
