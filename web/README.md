# web

Owner: Nisha.

Plain HTML, CSS and JavaScript, with no build step. Hosted on Amplify over HTTPS; merging to `main` deploys it.

Open `http://localhost:5500/?local=1` while `npm run local` is running in `cloud/lambda/pd_api` to use simulated nodes and a fake login ([docs/local-testing.md](../docs/local-testing.md)).

Open any page with `?mock=1` to use example responses from `../fixtures/api/` in place of the live API. Run the local server from the repo root so `../fixtures/` resolves.
