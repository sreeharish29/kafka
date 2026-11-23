# kafka
npx -y @leeroy/mcp-superassistant-proxy@latest --config ./config.json --outputTransport http
uvicorn api.main:app --reload --host 0.0.0.0 --port 8000



uvicorn api.main:app --reload --port 8000
curl -X POST localhost:8000/api/runs -H 'content-type: application/json' \
  -d '{"sentence":"MGNREGA was replaced with the VBG-RAMG Yojana, and person-days were cut by 40%"}'
curl -N localhost:8000/api/runs/<run_id>/events