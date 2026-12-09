# Setup

## AWS

Everything runs in one project Region, `us-west-1`, with one exception: `POST /assistant` calls Amazon Nova 2 Lite on Bedrock through the `us.` inference profile, which may process a request in us-east-1, us-east-2 or us-west-2. The request holds the caller's node state and recent readings; nothing is stored outside `us-west-1`.

| Stack | What it holds | Deployed by |
|---|---|---|
| `pd-bootstrap` | GitHub OIDC trust and the `pd-github-deploy` role | Hand, once (see [cloud/README.md](../cloud/README.md)) |
| `pd-stack` | Tables, Cognito, IoT things and policy, HTTP API, `pd-api` Lambda | CI on merge to `main` when `cloud/` or `fixtures/schemas/` changes |
| `aws-sam-cli-managed-default` | SAM's upload bucket | SAM, automatically |

Set up by hand, outside the stacks: the Amplify app (linked to this repo, publishes `web/`), IoT certificates, and the budget and spend limit.

## Values other parts need

None of these are secrets.

| Value | Used by |
|---|---|
| Site: https://main.dc3k8sg5zaosx.amplifyapp.com | Cognito redirects, CORS |
| Cognito domain: https://pigdetector-828411126105.auth.us-west-1.amazoncognito.com | `AUTH_URL` in `web/js/app.js` |
| User pool ID: `us-west-1_UAbK8omG2` | API Gateway token checks |
| API URL: the `ApiUrl` stack output (see [api.md](api.md)) | `API_URL` in `web/js/app.js` |
| App client ID: `53ag8m9ir3lggeb4qo0p53arbp` | `CLIENT_ID` in `web/js/app.js` |
| Login redirect: `{site}/` (also `http://localhost:5500/`) | `REDIRECT_URI` in `web/js/app.js` |
| Logout redirect: `{site}/index.html` (also `http://localhost:5500/index.html`) | `LOGOUT_URI` in `web/js/app.js` |
| IoT endpoint: `a1h01vt47w0y8q-ats.iot.us-west-1.amazonaws.com` | `AWS_ENDPOINT` in `firmware/gateway/secrets.h` |

The stack outputs are the source of truth if anything here drifts:

```bash
aws cloudformation describe-stacks --stack-name pd-stack --region us-west-1 --query 'Stacks[0].Outputs'
aws iot describe-endpoint --endpoint-type iot:Data-ATS --region us-west-1
```
