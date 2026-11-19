---
title: Rate limit the notes API per client
summary: |
  Adds a **token-bucket rate limiter** keyed by `client_id` and checks it at the
  top of `NotesApi.handle`. Clients over their budget get `429` with a
  `Retry-After` header; everyone else sees no change.

  The bucket table is capped (`max_clients`) so a flood of unique ids cannot
  grow memory without bound. Three files: the limiter, its one call site, tests.
source: example/changes.diff (git format-patch -1)
---

## Overview

Before this change `NotesApi.handle` served every request unconditionally, so a
single noisy client could starve the store. This change adds a per-client
limit: **5 requests/second sustained, bursts of up to 10**.

The shape of the change, in the order the guide walks through it:

1. a new `RateLimiter` class (the whole idea lives here),
2. one call site in `NotesApi.handle`,
3. tests using an injected fake clock.

> [!NOTE]
> Nothing is persisted. Limits are per process and reset on restart.

## How a request flows

Every request now passes through the limiter before routing. The limiter is
the only new decision point; routing itself is untouched.

```mermaid
flowchart LR
  R[Request] --> L{limiter.allow client_id}
  L -- allowed --> H[route: GET / POST /notes]
  L -- over budget --> T[429 + Retry-After]
  H --> S[(NoteStore)]
```

## The token bucket

A bucket holds up to `burst` tokens and refills continuously at `rate` tokens
per second. Each request spends one token. The core is the refill-and-spend
block; the notes inside the excerpt sit right above the lines they describe:

```diff src/ratelimit.py 27-38
Refill, then spend. All state lives in one `Bucket` per client.
@ 29-31
First sighting of a client: make room if the table is full, then start it with a **full** bucket.
@ 32-34
`min(self.burst, ...)` caps the refill, so idle clients cannot bank unlimited tokens.
@ 38
The retry hint is exactly the time until one whole token exists: `(1 - tokens) / rate`.
```

Over a continuous flood, the number of requests let through grows linearly
after the initial burst:

```chart
{
  "type": "line",
  "title": "Requests allowed vs. seconds of continuous flooding (rate=5, burst=10)",
  "xLabel": "seconds",
  "yLabel": "cumulative allowed",
  "x": "t",
  "y": "allowed",
  "data": [
    {"t": 0, "allowed": 10}, {"t": 1, "allowed": 15}, {"t": 2, "allowed": 20},
    {"t": 3, "allowed": 25}, {"t": 4, "allowed": 30}, {"t": 5, "allowed": 35},
    {"t": 6, "allowed": 40}, {"t": 7, "allowed": 45}, {"t": 8, "allowed": 50}
  ]
}
```

## Bounding memory

A new bucket is created per unseen client id, which is attacker-controlled
input. `_evict_if_full` drops the least recently updated bucket once
`max_clients` is reached.

```diff src/ratelimit.py 40-43
```

> [!WARNING]
> Eviction scans every bucket with `min(...)`, so it is O(n) per *new* client
> once the table is full. Fine at 10 000 entries; revisit before raising the cap.

## Wiring it into the API

The limiter is injectable (defaulting to a fresh one) so tests and deployments
can supply their own. The constructor change lives in the second hunk of the file:

```diff src/api.py hunk 2
```

Zooming in on just the new check, which returns before any routing happens:

```diff src/api.py 36-44
@ 37-43
Rejected requests return here, before routing, so a limited client never touches the store.
@ 42
`math.ceil` rounds up: clients may wait a little longer than needed but never retry too early.
```

The old signature is shown here for comparison, using old-side line numbers:

```diff src/api.py old:30-31
@ old:30
The limiter was not a constructor argument before; existing callers keep working because it defaults to `None`.
```

## Tests

The tests inject a `FakeClock`, so no test sleeps. They cover burst-then-block,
refill after time passes, per-client independence, and the eviction bound.

```diff tests/test_ratelimit.py 12-17
```

## Risks and what to check

- **Per-process state.** Behind several workers each gets its own budget, so the
  effective limit is `workers x rate`.
- **Client identity.** `client_id` comes from the request; confirm the layer that
  fills it cannot be spoofed by the caller.
- **`Retry-After` rounding.** It is rounded *up* with `math.ceil`, so clients may
  wait up to a second longer than necessary but never retry too early.
- **Eviction cost.** See the warning above.

Run the tests with `pytest tests/test_ratelimit.py`.
