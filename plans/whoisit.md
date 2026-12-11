# Plan: whoisit.io

**Status:** Grilled 2026-12-11. Not yet planned; no slice started.

The valley's people are all generated already: every NPC machine has an account and a full name
(`npcUsername`, `inhabitant`), and `peopleOn(essid)` lists a network's people with their addresses
on its own zone. Nothing on the public web shows them. `backlog.md` ("More public websites") named
a people directory, `whoisit.io`, as the place to show who works where, and said it feeds
**deliberate rendezvous**: a player being led to another player by intel rather than stumbling
onto them. The grill made it a printed staff directory of the valley's listed workplaces, then a
live roll of players by the town they stand in.

---

## Grill record

All confirmed by the owner on 2026-12-11. Questions 1 and 2 were put on their own; the owner then
asked for the remaining recommendations as one list, and confirmed it whole.

**Facts the decisions rest on**, measured at v0.510.0: mapit.io lists a place when it stands in a
town, publishes a site and is not unlisted (`placesIn`, `core/mapit/pages.ts`). That set holds
**312 places and 1,198 people**, at most 8 to a place; the 28 placeless head offices hold another
132. An NPC has no job title. A player's one public identity is their **emailit handle** (the
login for mail, talkit and hireme). The server already knows the town a player stands in: rideit's
ticket page says "You are in <town>." from it.

**Scope**

1. **NPCs and players, NPCs first.** The NPC half makes the valley feel inhabited and costs no
   server state; the player half is what changes play, leading players to each other.
2. **Only the staff of listed workplaces: exactly mapit's set** (in a town, a site, not unlisted).
   The directory never points at a network the public web cannot already find, so homes,
   branches, hackerspaces and unlisted sites stay found only by leads, the council directory and
   suppliers (`discovery-architecture.md`, "Leads: the only way to a home"). One test ties the
   directory to mapit's places so the two cannot drift. The 28 head offices stay out for now.
3. **Two slices, two PRs:** slice 1 the NPC directory, slice 2 the player roll. One browser run
   at close-out covers both.

**The site**

4. **`whoisit.io`, a fixed site** appended to `FIXED_SITES`, at the next address in the placeless
   `193` block after buyit.io, so no address moves.
5. **A printed directory, as mapit is a printed atlas.** The NPC pages are files generated onto
   its box with the box (sshd and nginx, a root password no wordlist holds, its own
   `access.log`). Whoever roots it rewrites the directory for everybody; the guardian patrols it
   and `guardian.ts restore whoisit.io` puts it back. Nothing on the NPC pages is live.
6. **Three levels.** `/` lists the towns with a count of places and people; `/<town>.html` lists
   the town's workplaces, each linking to its staff page; `/<town>/<place>.html` is the staff
   page, one row per person sorted by surname, with a link to the place's own site. No page
   prints an address or a wifi name, as mapit's do not. Plain HTML, no line past 80 columns as
   `lynx` lays it out.
7. **No search.** Static pages cannot search, and findit is the valley's search. findit crawls
   `/index.html` only, so it finds the directory (by "people", "directory", "staff"), never a
   person by name.

**A staff row**

8. **Full name, job title, work email.** No machine name, no phone.
9. **Job titles are new content:** a pool keyed by the place's category and the person's machine
   role (a webserver's account at a shop: "Web developer"; a café workstation: "Barista" or
   "Manager"; healthcare: "GP", "Practice nurse"). A title is a lead of its own: it says whose
   account likely runs the server.
10. **The email is the address the boxes' mail already uses**, `<account>@<network>.lan`, so one
    person has one address everywhere. It gives away each person's login name, deliberately: a
    public staff directory is a recon source, and players learn that the hard way. It makes
    `hydra -l <user>` against those boxes easier; accepted.

**Discovery**

11. **findit lists it; nothing else points to it.** No hackademy chapter, no link from mapit. Its
    front page's title and description name a people directory and Harrow Valley.
12. **`whois` is unchanged.** It answers addresses, never people.

**Players (slice 2)**

13. **A player is listed by their emailit handle.** A player with no emailit account does not
    appear.
14. **An entry shows the handle and the town the player stands in now**: the town they last rode
    to or, until their first ride, the one their key starts them in (rideit's "You are in" rule).
    No network, no address. A lead, not a route: the town says where to scan, and traces and
    `whois` stay the precise way.
15. **Everyone is listed; no opt-out.** One harsh rule, as hireme's `/contractors` roll has none.
16. **`/players` is answered by the server, never a file**, as hireme's `/contractors` is: a
    defaced front page cannot hide it, a dark whoisit answers none, and each fetch is a
    `GET /players` line in its `access.log`. The front page links to it.
17. **One page, sorted by handle, no paging** while players are few; page it when it grows.
    Bots and MCP agents are listed like anyone, as agents are indistinguishable in the world.
18. **No migration expected.** Handle → key and key → town look stored already; the plan
    confirms the tables. If one is needed, it goes to prod before the merge.

**Left out on purpose** (to `backlog.md` on close-out): head-office and branch staff; anybody's
home; a page per person; a live NPC directory (a bricked shop dropping off); a search box; a
player's network or address; an opt-out; finding a person by name through findit.
