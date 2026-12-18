# Organization settings

Administrators run the site from **Organization** in the avatar menu. Each tab is one job:

| Tab        | What it is for                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Members    | Invite people (one by one or from a CSV), change roles, remove members. See [sharing.md](sharing.md).                        |
| Roles      | The four built-in roles and any custom ones, as lists of privileges.                                                         |
| Access     | Who sees what by default: the starting role, default sharing and licence for new datasets.                                   |
| Site       | How the site looks and opens, in three groups (below). One Save for all of it.                                               |
| Status     | Usage, and the catalog's health card (below).                                                                                |
| Activity   | Who did what, kept in an archive table; Download CSV for audits. See [security.md](security.md).                             |
| Deployment | Everything the stack made in your AWS account, and Delete site. See [resources.md](resources.md) and [deploy.md](deploy.md). |

## Site

- **Identity**: _Brand and organization_ (site name, accent colour, logo, tab icon; the organization's name, contact
  email, website and credit line) and _Language_ (the site's default: English, German, French, Spanish, Portuguese,
  Chinese, Japanese, Arabic or Hindi; a visitor can pick another from the site bar). The organization's name, website
  and email are also the host provider written into every dataset published here; without them it is the catalog's
  title.
- **Pages**: _Home page_ (headline, tagline, picture, search, featured groups), _Banner_ (a notice on every page, with
  an optional showing window), _Footer links_ and _Error pages_ (the wording of not found, sign in and no access).
- **Maps**: _Defaults and basemaps_: the basemap and area maps open on, units, whether the public online basemaps are
  offered, and your own basemaps (see the library's [basemaps guide](https://github.com/earthal-labs/regolith-ui/blob/main/docs/basemaps.md)).

## Status

**Usage** counts datasets, maps, members and groups, and the catalog's size (from the root `versions.json`).

**Health** is one card: the catalog's grade on the five areas of the Portolan catalog rubric a program can check, with
the last catalog check's findings under the area each counts against. **Check now** starts a `check` job: it downloads
the catalog's JSON and Markdown, runs `portolan check --metadata --no-data --live` against the site's address, and writes
the findings to `health/latest.json` in the work bucket.

- Open a finding to see what to do, the rule, and the datasets it is about. **Accept** takes a kind of finding you
  decided to keep out of the counts until the next check.
- **Save drawn thumbnails** (under "no thumbnail") draws each missing picture the way the dataset cards do and saves it
  as the dataset's own thumbnail, like Edit details > Thumbnail.
- A dataset has a default style when it lists one (save it from the map's symbology panel) or declares its look in
  `regolith:symbology`, a `regolith:join` colour or `regolith:wind`.
