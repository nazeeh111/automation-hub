// Each starter is an editable request and its test criteria, not a workflow definition.
const inputStep = 'Start manually and read from an editable input step containing synthetic examples.';

export const authoringRecipes = [
  {
    id: 'opportunities',
    label: 'Internships, scholarships & opportunities',
    request: `Build an opportunity shortlist from records with title, category, URL, deadline, and eligibility tags.
${inputStep}
Match rules: allow internship, scholarship, and fellowship; require the student eligibility tag; include deadlines from the input as-of date through 30 days ahead (inclusive, UTC).
Deduplicate by URL, sort by earliest deadline, and return at most 10 results as a review list. Report missing or invalid deadlines separately. Leave all applications for manual review.`,
    criteria: [
      'An eligible opportunity due exactly 30 days after the as-of date is included; expired and ineligible opportunities are excluded.',
      'Duplicate URLs appear once; results are sorted by deadline and capped at 10.',
      'A missing deadline appears in the review exceptions and no application is submitted.',
    ],
  },
  {
    id: 'research',
    label: 'Research & publication watch',
    request: `Build a literature digest from publication metadata (title, abstract, publication date, DOI, and source URL).
${inputStep}
Match rules: keep records about energy storage published in the preceding 14 days relative to the supplied as-of date (UTC). Match the phrase in the title or abstract, ignoring case.
Deduplicate by normalized DOI, falling back to source URL when there is no DOI. Return at most 10 newest matches with source links and the matched text for review.`,
    criteria: [
      'A recent title or abstract match is included; a record outside the 14-day window or without the phrase is excluded.',
      'DOIs that differ only by case or a doi.org prefix are collapsed into one result.',
      'Every digest entry includes its source URL and matching excerpt; no content is published.',
    ],
  },
  {
    id: 'inbox',
    label: 'Inbox & relationship follow-up',
    request: `Build a follow-up queue from thread IDs, relationship tags, the date of the last incoming message, and flags for reply needed, opt-out, closed, and automated.
${inputStep}
Follow-up rules: flag threads tagged collaborator that have been awaiting our reply for at least 3 calendar days (UTC), using the supplied as-of date. Skip opted-out, closed, and automated threads.
Return one review item per thread ID, oldest first, with the thread ID, due date, and reason. Keep message bodies out of the output; leave all sending and inbox changes to the operator.`,
    criteria: [
      'An open collaborator thread awaiting a reply for at least 3 days is queued once; recent threads are excluded.',
      'Opted-out, closed, and automated threads are excluded even when they match the age and relationship rules.',
      'The queue includes the thread ID, due date, and reason without message bodies; no messages are sent and no inbox state changes.',
    ],
  },
  {
    id: 'newsletters',
    label: 'Newsletter & content drafts',
    request: `Build a newsletter draft from entries with title, URL, topic, editorial status, and a short description.
${inputStep}
Editorial rules: include only entries marked approved; group them under Research or Community using the topic field; limit each section to 3 distinct URLs in input order. Flag entries with unknown topics or missing URLs for review.
Return a Markdown draft with source links and a separate review list. Keep sending and publishing manual.`,
    criteria: [
      'The draft excludes unapproved entries and has at most 3 distinct linked entries per section in input order.',
      'An approved entry with a missing URL or unknown topic is listed for review rather than inserted into the draft.',
      'An empty selection produces a clear no-content result; the workflow never sends or publishes the draft.',
    ],
  },
  {
    id: 'ideas',
    label: 'Saved ideas & reading queue',
    request: `Build an idea inbox review from notes and links with stable IDs, titles, and optional URLs and tags.
${inputStep}
Routing rules: group ideas tagged project under Projects, ideas tagged reading under Reading, and everything else under Unsorted. If both tags are present, Projects takes precedence.
Deduplicate links by normalized URL (ignore fragments and utm_ query parameters); deduplicate notes without URLs by stable ID. Keep the first occurrence and return its original ID and link so the operator can review it. Leave original items untouched.`,
    criteria: [
      'An idea tagged both project and reading goes only into Projects, and an untagged idea goes into Unsorted.',
      'Links that differ only by a fragment or utm_ parameter collapse to their first occurrence; distinct notes without links stay distinct.',
      'The output retains original IDs and URLs where present and does not write back to the source.',
    ],
  },
  {
    id: 'project-monitor',
    label: 'Project monitoring & status reports',
    request: `Build a project health report from task snapshots with task ID, title, state, due date, and last update, plus an as-of date.
${inputStep}
Health rules (UTC): across open tasks, report blocked when any task is blocked; otherwise report needs_attention if a task is overdue or has had no update in 7 days; otherwise report healthy. Treat missing snapshots as no_data; flag malformed tasks separately.
Return a JSON report with status, counts of open, blocked, overdue, and stale tasks, and the IDs that need attention. Include a short summary of the counts without task names or IDs. Keep the report in the workflow output for review.`,
    criteria: [
      'A blocked task takes priority over overdue and stale tasks; overdue or stale alone returns needs_attention.',
      'Completed tasks do not affect health; the report includes exact counts and lists each flagged task ID once.',
      'An empty snapshot returns no_data, malformed tasks are flagged separately, and the report is emitted only as workflow output.',
    ],
  },
];
