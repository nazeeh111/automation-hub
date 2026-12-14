// These snippets are shipped as readable JavaScript in each exported Code node.
const integerRules = String.raw`function requiredInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error(name + ' must be a nonnegative integer.');
  return value;
}`;

const textRules = String.raw`function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw Error(name + ' must be nonempty text.');
  return value.trim();
}`;

const listRules = String.raw`function requiredList(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw Error(name + ' must be a list of nonempty strings.');
  }
  return value;
}`;

const dates = String.raw`const dayMs = 86400000;

function dateDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time / dayMs : null;
}

function asOfDay(value) {
  const day = dateDay(value);
  if (day === null) throw Error('Set asOf to a valid YYYY-MM-DD UTC date.');
  return day;
}`;

const links = String.raw`function readUrl(value) {
  if (typeof value !== 'string') return null;
  // Keep URLs as data. No network, implicit base URL, or embedded credentials.
  return /^(https?):\/\/([a-z0-9.-]+(?::[0-9]+)?)(\/[^?#<>\s\\]*)?(?:\?([^#<>\s\\]*))?(?:#[^<>\s\\]*)?$/i.exec(value.trim());
}`;

export const transforms = {
  opportunities: [integerRules, textRules, listRules, dates, links, String.raw`const categories = requiredList(rules.categories, 'rules.categories');
const eligibilityTag = requiredText(rules.eligibilityTag, 'rules.eligibilityTag');
const firstDay = asOfDay(asOf);
const through = firstDay + requiredInteger(rules.daysAhead, 'rules.daysAhead');
const limit = requiredInteger(rules.limit, 'rules.limit');
const exceptions = [];
const eligible = [];
for (const [index, record] of records.entries()) {
  const deadline = dateDay(record?.deadline);
  if (deadline === null) {
    exceptions.push({ index, title: record?.title ?? null, reason: 'missing_or_invalid_deadline' });
    continue;
  }
  if (deadline < firstDay || deadline > through || !categories.includes(record.category)
      || !Array.isArray(record.eligibilityTags) || !record.eligibilityTags.includes(eligibilityTag)) continue;
  if (!readUrl(record.url)) {
    exceptions.push({ index, title: record.title ?? null, reason: 'missing_or_invalid_url' });
    continue;
  }
  const { title, category, url } = record;
  eligible.push({ title, category, url, deadline: record.deadline });
}
eligible.sort((left, right) => left.deadline.localeCompare(right.deadline));
const byUrl = new Map();
for (const entry of eligible) {
  if (!byUrl.has(entry.url.trim())) byUrl.set(entry.url.trim(), entry);
}
return { count: Math.min(byUrl.size, limit), shortlist: [...byUrl.values()].slice(0, limit), exceptions };`],

  research: [integerRules, textRules, dates, links, String.raw`const phrase = requiredText(rules.phrase, 'rules.phrase').toLowerCase();
const newest = asOfDay(asOf);
const oldest = newest - requiredInteger(rules.daysBack, 'rules.daysBack');
const limit = requiredInteger(rules.limit, 'rules.limit');
const matches = [];
for (const record of records) {
  const day = dateDay(record?.publicationDate);
  if (day === null || day < oldest || day > newest || !readUrl(record.sourceUrl)) continue;
  const match = [record.title, record.abstract].find(value =>
    typeof value === 'string' && value.toLowerCase().includes(phrase));
  if (match === undefined) continue;
  const offset = match.toLowerCase().indexOf(phrase);
  const excerpt = match.slice(Math.max(0, offset - 50), offset + phrase.length + 50).trim();
  const doi = typeof record.doi === 'string'
    ? record.doi.trim().toLowerCase().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/|(?:dx\.)?doi\.org\/)/, '')
    : '';
  const { title, publicationDate, sourceUrl } = record;
  matches.push({ title, publicationDate, sourceUrl, excerpt, doi: doi || null });
}
matches.sort((left, right) => right.publicationDate.localeCompare(left.publicationDate));
const byPaper = new Map();
for (const entry of matches) {
  const key = entry.doi ? 'doi:' + entry.doi : 'url:' + entry.sourceUrl.trim();
  if (!byPaper.has(key)) byPaper.set(key, entry);
}
return { count: Math.min(byPaper.size, limit), digest: [...byPaper.values()].slice(0, limit) };`],

  inbox: [integerRules, textRules, dates, String.raw`const tag = requiredText(rules.relationshipTag, 'rules.relationshipTag');
const minAge = requiredInteger(rules.minAgeDays, 'rules.minAgeDays');
const today = asOfDay(asOf);
const byThread = new Map();
for (const record of records) {
  if (typeof record?.threadId !== 'string' || !record.threadId.trim()) continue;
  const lastIncoming = dateDay(record.lastIncomingDate);
  if (lastIncoming === null || lastIncoming > today) continue;
  const previous = byThread.get(record.threadId);
  // Use the latest thread snapshot. Prefer a closed/opted-out snapshot on ties.
  if (!previous || lastIncoming > previous.lastIncoming
      || (lastIncoming === previous.lastIncoming && (record.optedOut || record.closed || record.automated || !record.replyNeeded))) {
    byThread.set(record.threadId, { record, lastIncoming });
  }
}
const queue = [];
for (const { record, lastIncoming } of byThread.values()) {
  if (record.replyNeeded !== true || record.optedOut || record.closed || record.automated || today - lastIncoming < minAge
      || !Array.isArray(record.relationshipTags) || !record.relationshipTags.includes(tag)) continue;
  const dueDate = new Date((lastIncoming + minAge) * dayMs).toISOString().slice(0, 10);
  queue.push({ threadId: record.threadId, dueDate, reason: 'awaiting_reply' });
}
queue.sort((left, right) => left.dueDate.localeCompare(right.dueDate));
return { count: queue.length, queue };`],

  newsletters: [integerRules, textRules, links, String.raw`const status = requiredText(rules.approvedStatus, 'rules.approvedStatus');
const perSection = requiredInteger(rules.perSection, 'rules.perSection');
if (!rules.sections || typeof rules.sections !== 'object' || Array.isArray(rules.sections)) {
  throw Error('rules.sections must map topic keys to headings.');
}
const sections = new Map(Object.entries(rules.sections).map(([key, heading]) =>
  [key, { heading: requiredText(heading, 'rules.sections.' + key), urls: new Set(), entries: [] }]));
const review = [];
for (const [index, record] of records.entries()) {
  if (record?.editorialStatus !== status) continue;
  const section = sections.get(record.topic);
  const reasons = [];
  if (!section) reasons.push('unknown_topic');
  if (!readUrl(record.url)) reasons.push('missing_or_invalid_url');
  if (reasons.length) {
    review.push({ index, title: record.title ?? null, reasons });
    continue;
  }
  const url = record.url.trim();
  if (section.urls.has(url) || section.entries.length >= perSection) continue;
  section.urls.add(url);
  section.entries.push({ title: record.title, url, description: record.description });
}
function markdownText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().replace(/[\\\[\]*_~\x60<>]/g, '\\$&') : '';
}
const blocks = [];
let count = 0;
for (const { heading, entries } of sections.values()) {
  if (!entries.length) continue;
  count += entries.length;
  const rows = entries.map(({ title, url, description }) => {
    const link = '[' + (markdownText(title) || 'Source') + '](<' + url + '>)';
    const blurb = markdownText(description);
    return '- ' + link + (blurb ? ' — ' + blurb : '');
  });
  blocks.push('## ' + markdownText(heading) + '\n\n' + rows.join('\n'));
}
return { status: count ? 'draft' : 'no_content', count, markdown: blocks.join('\n\n'), review };`],

  ideas: [textRules, listRules, links, String.raw`if (!Array.isArray(rules.routes)) throw Error('rules.routes must be an ordered list.');
const routes = rules.routes.map(route => ({
  tag: requiredText(route?.tag, 'route.tag'), group: requiredText(route?.group, 'route.group'),
}));
const fallback = requiredText(rules.fallbackGroup, 'rules.fallbackGroup');
const ignoredPrefixes = requiredList(rules.ignoredQueryPrefixes, 'rules.ignoredQueryPrefixes').map(prefix => prefix.toLowerCase());
const groups = new Map([...routes.map(route => route.group), fallback].map(group => [group, []]));
const exceptions = [];
const seen = new Set();
for (const [index, record] of records.entries()) {
  if (typeof record?.id !== 'string' || !record.id.trim()) {
    exceptions.push({ index, reason: 'missing_id' });
    continue;
  }
  const url = record.url || null;
  const parsed = url === null ? null : readUrl(url);
  if (url !== null && !parsed) {
    exceptions.push({ index, id: record.id, reason: 'invalid_url' });
    continue;
  }
  let key = 'note:' + record.id;
  if (parsed) {
    const [, scheme, authority, path, query] = parsed;
    const schemeName = scheme.toLowerCase();
    const host = authority.toLowerCase().replace(schemeName === 'https' ? /:443$/ : /:80$/, '');
    const params = query?.split('&').filter(part =>
      !ignoredPrefixes.some(prefix => part.split('=', 1)[0].toLowerCase().startsWith(prefix)));
    key = schemeName + '://' + host + (path || '/') + (params?.length ? '?' + params.join('&') : '');
  }
  if (seen.has(key)) continue;
  seen.add(key);
  const tags = Array.isArray(record.tags) ? record.tags : [];
  const group = routes.find(route => tags.includes(route.tag))?.group ?? fallback;
  groups.get(group).push({ id: record.id, title: record.title ?? null, ...(url !== null ? { url } : {}) });
}
return { count: seen.size, groups: Object.fromEntries(groups), exceptions };`],

  'project-monitor': [integerRules, listRules, dates, String.raw`const completedStates = requiredList(rules.completedStates, 'rules.completedStates');
const blockedStates = requiredList(rules.blockedStates, 'rules.blockedStates');
const staleDays = requiredInteger(rules.staleDays, 'rules.staleDays');
const today = asOfDay(asOf);
const byId = new Map();
const malformed = [];
for (const [index, task] of records.entries()) {
  const id = typeof task?.id === 'string' && task.id.trim() ? task.id : null;
  const updated = dateDay(task?.lastUpdated);
  const due = dateDay(task?.dueDate);
  if (!id || typeof task.state !== 'string' || !task.state.trim() || updated === null || updated > today
      || (task.dueDate != null && task.dueDate !== '' && due === null)) {
    malformed.push({ index, id, reason: 'invalid_task' });
    continue;
  }
  if (!byId.has(id) || updated >= byId.get(id).updated) byId.set(id, { task, due, updated });
}
const counts = { open: 0, blocked: 0, overdue: 0, stale: 0 };
const attentionIds = [];
for (const [id, { task, due, updated }] of byId) {
  if (completedStates.includes(task.state)) continue;
  const blocked = blockedStates.includes(task.state);
  const overdue = due !== null && due < today;
  const stale = today - updated >= staleDays;
  counts.open += 1;
  counts.blocked += Number(blocked);
  counts.overdue += Number(overdue);
  counts.stale += Number(stale);
  if (blocked || overdue || stale) attentionIds.push(id);
}
let status = byId.size ? 'healthy' : 'no_data';
if (counts.blocked) status = 'blocked';
else if (counts.overdue || counts.stale) status = 'needs_attention';
const summary = counts.open + ' open, ' + counts.blocked + ' blocked, ' + counts.overdue + ' overdue, ' + counts.stale + ' stale';
return { status, summary, counts, attentionIds, malformed };`],
};
