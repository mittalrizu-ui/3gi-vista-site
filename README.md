# 3Gi Vista – CSTARI site (Hostinger VPS)

Serves https://cstari.3gi.co.in from the Hostinger VPS.

- `public/` – the 3Gi Vista page and logos (the same files the site serves before sign-in; no passwords or project data – those stay in the Google Sheet behind the login).
- `make_compose.py` – rebuilds `docker-compose.yaml` from `public/`.
- `docker-compose.yaml` – nginx container: serves `public/` and forwards `/api`, drawings and anything else to the Netlify project `3gi-vista-cstari` (logins, roles, Google Sheet).

Publish: replace files in `public/`, run `python3 make_compose.py`, push, then re-create the Hostinger Docker project `3gi-vista-cstari` from
`https://raw.githubusercontent.com/mittalrizu-ui/3gi-vista-site/main/docker-compose.yaml`.

Powered by 3Gi Automation · business@3gi.co.in · +91-9217300662
