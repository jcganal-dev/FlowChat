@echo OFF
.\.venv\Scripts\python.exe -m uvicorn api:app --port 5000
PAUSE