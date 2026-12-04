# web

Owner: Nisha.

Plain HTML, CSS and JavaScript, with no build step. Hosted on Amplify over HTTPS; merging to `main` deploys it.

## Pages

| Page | Login needed | What it shows | API calls |
|---|---|---|---|
| `index.html` | No | Home: the app, sensors, outputs, auto rules, system diagram | none |
| `dashboard.html` | Yes | Your nodes: live cards, charts, pig visits, register and remove | `GET /nodes`, `GET /nodes/available`, `POST /nodes`, `DELETE /nodes/{id}`, `GET /nodes/{id}/history` |
| `team.html` | No | Wonhee, Peyton, Nisha and what each built | none |
| `references.html` | No | Libraries, APIs, tutorials, AI tools and how we used them | none |
| `callback.html` | n/a | "Signing you in…", swaps the code for tokens, goes to the dashboard | Cognito `/oauth2/token` |

## Files

- `css/style.css`: styles for every page.
- `js/auth.js`: Cognito login (code + PKCE), logout, the session token, and local test mode.
- `js/nav.js`: the Log in / Log out buttons in the shared header.
- `js/callback.js`: finishes login on `callback.html`.
- `js/app.js`: the dashboard.
- `img/system-diagram.svg`: the full system diagram shown on the home page.

The header and footer are repeated in each HTML page, since there is no build step. Change the nav in all four pages together.

## Try it locally

Open `http://localhost:5500/dashboard.html?local=1` while `npm run local` is running in `cloud/lambda/pd_api` to use simulated nodes and a fake login ([docs/local-testing.md](../docs/local-testing.md)). The name after `local=` is remembered for the tab, so the other pages keep you signed in.
