---
title: Platform sync — storage migration
created: 2026-10-03T15:00:00+02:00
modified: 2026-10-03T16:12:00+02:00
tags: [work, meetings]
attendees: [Mira, Jonas, Priya]
---

**Decision:** move blob storage off the self-hosted cluster by end of Q1.

Open questions:

- Egress costs during the dual-write period — Priya to estimate.
- Do we keep the old cluster as cold backup for 90 days? Leaning yes.

Action items:

- [ ] Jonas: inventory buckets with > 1 TB
- [ ] Mira: draft the rollback plan
- [ ] Me: write the migration RFC by the 17th
