NEBULA Console (Windows)
========================
Runs as a desktop app: starts the embedded Go API server on 127.0.0.1 and opens
a native WebView2 window (Microsoft Edge WebView2 Runtime, preinstalled on
Windows 10/11). If WebView2 is unavailable the UI opens in your browser.

Data directory: %AppData%\nebula-console\data  (SQLite: nebula.db)
Override:       nebula-console.exe --data-dir D:\nebula-data --port 3192
Browser mode:   nebula-console.exe --browser
