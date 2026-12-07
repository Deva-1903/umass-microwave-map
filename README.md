# Microwave Map (UMass Amherst, unofficial)

A map of microwaves on the UMass Amherst campus. It sorts them by walking
distance from where you are, and anyone can add one that is missing or report
what they found at an existing one.

Student project, not affiliated with UMass Amherst.

## Run it

It is a static site with no build step:

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

Location only works on `localhost` or over HTTPS (a browser rule).

With `config.js` left empty the app runs in demo mode: the starting pins come
from `seeds.js`, and anything you add or report is saved in that browser only.

## How verification works

Every microwave has a status that comes from what visitors report:

| Report | Meaning |
| --- | --- |
| Confirmed | I found and used this microwave. |
| Broken | The microwave isn't working. |
| Not found | I couldn't locate it. |
| Restricted | Only certain students or staff can access it. |
| Removed | The microwave is no longer there. |

- New microwaves appear straight away as **Unverified**, and stay that way
  until someone other than the person who added them reports Confirmed.
- The most recent report sets the status. The app also shows how many people
  in a row have said the same thing and when it was last verified working.
- Each person has one current report per microwave; reporting again replaces it.
- Restricted is a separate flag, so a microwave can be Confirmed and Restricted.
- A confirmation older than 180 days shows as **Needs re-check**.
- Removed microwaves stay on the map, greyed out and sorted last, so one wrong
  report can be corrected by the next visitor.

There are no accounts. A random id stored in each browser stands in for "a
person", which is enough to stop accidental double counting but not a
determined vandal. The database also rate-limits adds and reports.

## Going live

1. **Database.** Create a Supabase project, run `supabase/schema.sql` in its
   SQL editor, then put the project URL and publishable key in `config.js`.
   Both are public values. Free Supabase projects pause after a week with no
   traffic and need a click in the dashboard to wake up.
2. **Hosting.** Upload the folder to any static host that serves HTTPS
   (GitHub Pages, Netlify, Cloudflare Pages).

## Moderating

Edit or delete rows in the `microwaves` table from the Supabase dashboard.
Deleting a microwave also deletes its reports. To correct the details of an
entry (floor, exact spot, notes), edit the row there; the app has no edit
screen.

## Files

- `index.html`, `styles.css`, `app.js`: the app
- `config.js`: database connection
- `buildings.js`: campus building names and centre points, from OpenStreetMap
- `seeds.js`: starting pins for demo mode
- `supabase/schema.sql`: tables, access rules, and the two write functions

Map data © OpenStreetMap contributors.
