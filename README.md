Program: Create a local MCP Server that transcribes YouTube videos of any length.

Initial setup commands:
mkdir YouTube
cd YouTube
npm init -y
npm install express openai dotenv @modelcontextprotocol/sdk zod
Ensure Python is installed.  https://www.python.org/downloads/
Install yt-dlp.  python3 -m pip install --no-deps -U yt-dlp
Create an apiKey for Openai.  
touch .env
OPENAI_API_KEY = "apiKey from Openai"
Put some credit in the Openai account.

Add the tool to Claude or your AI of choice.
    "youtube transcriber": {
      "command": "node",
      "args": [
        "--env-file=/Users/glen/Development/YouTube/.env",
        "/Users/glen/Development/YouTube/index.js"]
    },

    
Tell the AI to "transcribe the following YouTube video ..."
