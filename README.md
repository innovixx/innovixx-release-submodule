# Release and deploy submodule

A reusable GitHub Action that creates or promotes a release for a Git submodule, dispatches the component's deployment workflow at that version tag, and waits for the configured deployment job to finish.

## Usage

The calling repository must check out the commit containing the submodule and provide a GitHub App token for the component repository.

```yaml
name: Release and deploy

on:
  workflow_dispatch:
    inputs:
      environment:
        description: Deployment environment
        required: true
        type: choice
        options:
          - staging
          - production

permissions:
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout monorepo
        uses: actions/checkout@v4

      - name: Create component token
        id: component-token
        uses: actions/create-github-app-token@v3
        with:
          client-id: ${{ vars.RELEASE_APP_CLIENT_ID }}
          private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
          owner: innovixx
          repositories: my-component
          permission-actions: write
          permission-contents: write

      - name: Release and deploy component
        id: component
        uses: innovixx/innovixx-release-submodule@1
        with:
          path: component
          environment: ${{ inputs.environment }}
          token: ${{ steps.component-token.outputs.token }}
          environments: |
            [
              {
                "name": "staging",
                "workflow": "deploy_staging.yml",
                "deployJob": "Deploy",
                "release": "prerelease"
              },
              {
                "name": "production",
                "workflow": "deploy_production.yml",
                "deployJob": "Deploy",
                "release": "stable",
                "promotionRequires": ["staging"]
              }
            ]
```

The action reads the component repository URL from `.gitmodules` and the component commit from the checked-out monorepo commit. `workflow` is a workflow filename under `.github/workflows/` in the component repository. Each configured environment must use a distinct workflow.

## Inputs

| Input | Required | Description |
| --- | --- | --- |
| `path` | Yes | Submodule path in the checked-out monorepo. |
| `environment` | Yes | Name of the selected environment; must match an entry in `environments`. |
| `environments` | Yes | JSON array configuring environment names, workflow filenames, deployment job names, release kinds, and optional promotion requirements. |
| `token` | Yes | GitHub token with access to the component repository. The token is not logged. |

Each environment entry has these fields:

| Field | Description |
| --- | --- |
| `name` | Environment identifier. |
| `workflow` | Distinct workflow filename supporting `workflow_dispatch`. |
| `deployJob` | Exact display name of the deployment job to verify. |
| `release` | `prerelease` or `stable`. |
| `promotionRequires` | Optional list of environments that must have a successful deployment before an existing prerelease can be promoted. This does not block creating a new stable release. |

The GitHub App token needs **Contents: write** to create tags and releases and **Actions: write** to dispatch workflows and inspect runs. The calling workflow itself can keep `contents: read` if it uses an App token for component access.

## Outputs

| Output | Description |
| --- | --- |
| `version` | Version read from `package.json` at the recorded submodule commit. |
| `release-url` | Component release URL. |
| `release-outcome` | `created`, `promoted`, or `reused`. |
| `deployment-outcome` | `success`, `skipped`, or `failure`. |
| `deployment-run-url` | Deployment run URL, when available. |

## Release and deployment behavior

- The component version must be valid semantic versioning without build metadata. Its tag must point to the exact submodule commit.
- A missing release is created as a prerelease or stable release according to the selected environment.
- An existing prerelease is promoted for a stable environment only after its configured `promotionRequires` deployments have succeeded. Existing stable releases are never demoted.
- The selected workflow is dispatched at the version tag. A previous successful deployment of that version in the selected environment is reused; an unsuccessful latest run must be rerun before retrying.
- The action waits up to 50 minutes for the selected deployment run and verifies both the workflow conclusion and the configured deployment job.
- Failures such as invalid configuration, tag mismatches, missing permissions, failed deployments, and timeouts fail the action.

Every component deployment workflow must support `workflow_dispatch` and deploy the checked-out tag. Remove automatic release-triggered deployment if it would duplicate this action's dispatch.