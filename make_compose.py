#!/usr/bin/env python3
"""Rebuild docker-compose.yaml from public/ (run after changing the site files).

The VPS runs nginx with public/ baked into the compose file (base64, split into <128 KB chunks).
nginx serves the page and logos itself and forwards everything else (/api, /drawings …) to the
Netlify project 3gi-vista-cstari, which keeps logins and the Google Sheet connection.
Deploy: push, then re-create the Hostinger Docker project 3gi-vista-cstari from the raw URL of this file.
"""
import base64, io, json, os, tarfile
HERE = os.path.dirname(os.path.abspath(__file__))
UP, DOM = '3gi-vista-cstari.netlify.app', 'cstari.3gi.co.in'
buf = io.BytesIO()
with tarfile.open(fileobj=buf, mode='w:gz', compresslevel=9) as tf:
    # drawings are large: they are fetched from GitHub when the container starts, to keep the command short
    tf.add(os.path.join(HERE, 'public'), arcname='.', filter=lambda ti: None if ti.name.startswith('./drawings') else ti)
DRAW_SHA = 'b11dfb555b3177bdef500c6f8ea7529620eab219'
draws = sorted(os.listdir(os.path.join(HERE, 'public', 'drawings')))
fetch = 'mkdir -p /srv/drawings && ' + ' ; '.join(f'(wget -q -T 60 -O /srv/drawings/{n} https://raw.githubusercontent.com/mittalrizu-ui/3gi-vista-site/{DRAW_SHA}/public/drawings/{n} || wget -q -T 90 -O /srv/drawings/{n} https://raw.githubusercontent.com/mittalrizu-ui/3gi-vista-site/{DRAW_SHA}/public/drawings/{n})' for n in draws) + ' ; '
b = base64.b64encode(buf.getvalue()).decode()
chunks = [b[i:i + 100000] for i in range(0, len(b), 100000)]
conf = f'''server {{
  listen 80;
  resolver 127.0.0.11 valid=60s ipv6=off;
  client_max_body_size 24m;
  root /srv;
  gzip on; gzip_types text/html application/javascript text/css image/svg+xml; gzip_min_length 1024;
  location = / {{ try_files /index.html =404; add_header Cache-Control "no-cache"; }}
  location = /index.html {{ add_header Cache-Control "no-cache"; }}
  location /assets/ {{ try_files $uri @netlify; add_header Cache-Control "public, max-age=3600"; }}
  location ~ ^/api/photos/[0-9-]+/video$ {{
    set $bill 3gi-vista-billing;
    client_max_body_size 310m;
    proxy_request_buffering off;
    proxy_pass http://$bill:8090;
    proxy_http_version 1.1;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 1800s;
    proxy_send_timeout 1800s;
  }}
  location ~ ^/api/photos/vs/ {{
    set $bill 3gi-vista-billing;
    proxy_pass http://$bill:8090;
    proxy_http_version 1.1;
    proxy_set_header Range $http_range;
    proxy_buffering off;
    proxy_read_timeout 600s;
  }}
  location ~ ^/api/(bill|photos|corr|visits)(/|$) {{
    set $bill 3gi-vista-billing;
    proxy_pass http://$bill:8090;
    proxy_http_version 1.1;
    proxy_set_header Authorization $http_authorization;
    proxy_read_timeout 60s;
  }}
  location /api/ {{
    set $api 3gi-vista-api;
    proxy_pass http://$api:8091;
    proxy_http_version 1.1;
    proxy_set_header Host {DOM};
    proxy_set_header X-Forwarded-Host {DOM};
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 90s;
  }}
  location / {{ try_files $uri @netlify; }}
  location @netlify {{
    set $up {UP};
    proxy_pass https://$up;
    proxy_http_version 1.1;
    proxy_ssl_server_name on;
    proxy_ssl_name {UP};
    proxy_set_header Host {UP};
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-Host {DOM};
    proxy_buffering off;
    proxy_read_timeout 90s;
  }}
}}
'''
cb = base64.b64encode(conf.encode()).decode()
script = ("mkdir -p /srv && printf '%s' \"$$@\" | base64 -d | tar xz -C /srv && { (" + fetch + "true) & } && echo " + cb +
          " | base64 -d > /etc/nginx/conf.d/default.conf && nginx -t && exec nginx -g 'daemon off;'")
cmd = ['sh', '-c', script, 'vista'] + chunks
labels = ['traefik.enable=true', f'traefik.http.routers.vista-cstari.rule=Host(`{DOM}`)', 'traefik.http.routers.vista-cstari.entrypoints=websecure',
          'traefik.http.routers.vista-cstari.tls=true', 'traefik.http.routers.vista-cstari.tls.certresolver=letsencrypt',
          f'traefik.http.routers.vista-cstari.tls.domains[0].main={DOM}', 'traefik.http.services.vista-cstari.loadbalancer.server.port=80']
asrc = {n: base64.b64encode(open(os.path.join(HERE, 'api', n), 'rb').read()).decode() for n in ('server.mjs', 'vista.bundle.mjs', 'blobs-shim.mjs')}
acmd = ['sh', '-c', 'mkdir -p /app && cd /app && ' + ' && '.join(f'echo {v} | base64 -d > {n}' for n, v in asrc.items()) + ' && exec node server.mjs']
bsrc = base64.b64encode(open(os.path.join(HERE, 'billing', 'server.mjs'), 'rb').read()).decode()
bcmd = ['sh', '-c', 'mkdir -p /app && echo ' + bsrc + ' | base64 -d > /app/server.mjs && exec node /app/server.mjs']
y = ('services:\n  api:\n    image: node:22-alpine\n    container_name: 3gi-vista-api\n    restart: unless-stopped\n'
     '    environment:\n      - PORT=8091\n      - DATA_DIR=/data\n      - VISTA_SHEET_URL=${VISTA_SHEET_URL:-}\n      - VISTA_SHEET_SECRET=${VISTA_SHEET_SECRET:-}\n'
     '      - VISTA_SESSION_SECRET=${VISTA_SESSION_SECRET:-}\n      - VISTA_ADMIN_USER=${VISTA_ADMIN_USER:-admin}\n      - VISTA_ADMIN_PASSWORD=${VISTA_ADMIN_PASSWORD:-}\n'
     '    volumes:\n      - vista-api:/data\n'
     '    command: ' + json.dumps(acmd) + '\n'
     '  billing:\n    image: node:22-alpine\n    container_name: 3gi-vista-billing\n    restart: unless-stopped\n'
     '    environment:\n      - DATA_DIR=/data\n      - ME_URL=http://3gi-vista-api:8091/api/me\n      - SHEET_URL=${VISTA_SHEET_URL:-}\n      - PHOTO_SECRET=${VISTA_SHEET_SECRET:-}\n'
     '    volumes:\n      - vista-billing:/data\n'
     '    command: ' + json.dumps(bcmd) + '\n'
     '  vista:\n    image: nginx:alpine\n    container_name: 3gi-vista-cstari\n    restart: unless-stopped\n    depends_on:\n      - billing\n      - api\n'
     '    command: ' + json.dumps(cmd) + '\n    labels:\n' + ''.join(f'      - {l}\n' for l in labels) +
     'volumes:\n  vista-billing:\n  vista-api:\n')
open(os.path.join(HERE, 'docker-compose.yaml'), 'w').write(y)
print(f'docker-compose.yaml: {len(y) // 1024} KB, {len(chunks)} chunks')
