import { exec } from 'child_process';
import fs from "fs";
import path from "path";
import os from "os";
import OpenAI from "openai";
import 'dotenv/config';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promisify } from 'util';

const execAsync = promisify(exec);

// Get API key from environment variable.  Run start up as node --env-file=/full/path/to/.env
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

// Initialize OpenAI client with the API key
const openai = new OpenAI({
  apiKey: OPENAI_API_KEY
});

// Create a proper temp directory path
function getTempDir() {
  const homeDir = os.homedir();
  const tempDir = path.join(homeDir, 'Development', 'Youtube', 'tmp');
  
  // Ensure the directory exists
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  
  return tempDir;
}

// Use a child process to run the Python package, yt-dlp, to download the audio component only
async function downloadAudio(url) {
  try {
    const tempDir = getTempDir();
    const outputPath = path.join(tempDir, 'audio.%(ext)s');
    
    console.error(`Downloading audio to: ${outputPath}`);
    const { stdout, stderr } = await execAsync(`yt-dlp -x --audio-format mp3  -o "${outputPath}" --force-overwrites "${url}"`);

    console.error('Download complete!');
    if (stderr) {
      console.error(`yt-dlp warnings: ${stderr}`);
    }
    return stdout;

  } catch (error) {
    console.error(`Error downloading audio: ${error.message}`);
    throw error;
  }
}

// Use LLM to convert audio to text
async function audio2text() {
  try {
    const dir = getTempDir();
    console.error(`Looking for audio files in directory: ${dir}`);
    const files = fs.readdirSync(dir);
    console.error(`Files in directory: ${files.join(', ')}`);
    
    // Find the audio file (assuming there's only one starting with 'audio.')
    const audioFile = files.find(file => file.startsWith('audio.'));
    
    if (!audioFile) {
      throw new Error('No audio file found. Make sure the download completed successfully.');
    }
    
    const audioPath = path.join(dir, audioFile);
    console.error(`Found audio file: ${audioPath}`);

    if (!fs.existsSync(audioPath)) {
      throw new Error(`Audio file not found at ${audioPath}`);
    }

    // Check the size of the audio file
    const stats = fs.statSync(audioPath);
    const fileSize = stats.size;
    console.error(`Audio file size: ${fileSize} bytes`);

    const MAX_CHUNK_SIZE = 1000000; // 24MB in bytes

    // If file is small enough, transcribe it directly
    if (fileSize <= MAX_CHUNK_SIZE) {
      console.error(`File size is under ${MAX_CHUNK_SIZE} bytes, transcribing directly`);
      
      const transcription = await openai.audio.transcriptions.create({
        file: fs.createReadStream(audioPath),
          model: "whisper-1",
      });
      
      console.error(`Transcription completed successfully.`);
      return transcription.text;
    } 
    // Otherwise, split the file and transcribe in chunks
    else {
      console.error(`File size exceeds ${MAX_CHUNK_SIZE} bytes, splitting into chunks`);
      
      // Calculate number of chunks needed
      const numChunks = Math.ceil(fileSize / MAX_CHUNK_SIZE);
      console.error(`Splitting into ${numChunks} chunks`);
      
      // Read the file as a buffer
      const fileBuffer = fs.readFileSync(audioPath);
      
      // Create arrays to hold all transcription promises and chunk paths
      const transcriptionPromises = [];
      const chunkPaths = [];
      
      // Set a reasonable concurrency limit to avoid overwhelming the API
      const MAX_CONCURRENT_REQUESTS = 10;
      
      // First, create all chunk files
      for (let i = 0; i < numChunks; i++) {
        const start = i * MAX_CHUNK_SIZE;
        const end = Math.min((i + 1) * MAX_CHUNK_SIZE, fileSize);
        const chunkSize = end - start;
        
        console.error(`Creating chunk ${i+1}/${numChunks} (${start}-${end}, size: ${chunkSize} bytes)`);
        
        // Create a chunk buffer and copy data
        const chunkBuffer = Buffer.alloc(chunkSize);
        fileBuffer.copy(chunkBuffer, 0, start, end);
        
        // Create a temporary file for this chunk
        const chunkPath = path.join(dir, `chunk_${i}.${path.extname(audioFile)}`);
        fs.writeFileSync(chunkPath, chunkBuffer);
        chunkPaths.push(chunkPath);
        
        // Create a transcription promise (don't await it yet)
        transcriptionPromises.push({
          index: i,
          promise: () => openai.audio.transcriptions.create({
            file: fs.createReadStream(chunkPath),
            model: "whisper-1",
          }).then(result => {
            console.error(`Chunk ${i+1}/${numChunks} transcription completed`);
            return { index: i, text: result.text };
          }).catch(error => {
            console.error(`Error transcribing chunk ${i+1}/${numChunks}: ${error.message}`);
            return { index: i, text: "", error: error.message };
          })
        });
      }
      
      console.error(`Created ${transcriptionPromises.length} chunks, processing in batches of ${MAX_CONCURRENT_REQUESTS}`);
      
      // Process chunks in batches to control concurrency
      const results = [];
      
      for (let i = 0; i < transcriptionPromises.length; i += MAX_CONCURRENT_REQUESTS) {
        const batch = transcriptionPromises.slice(i, i + MAX_CONCURRENT_REQUESTS);
        console.error(`Processing batch of ${batch.length} chunks (${i+1}-${Math.min(i+MAX_CONCURRENT_REQUESTS, transcriptionPromises.length)})`);
        
        // Execute this batch in parallel
        const batchResults = await Promise.all(batch.map(item => item.promise()));
        results.push(...batchResults);
        
        console.error(`Completed batch ${Math.floor(i/MAX_CONCURRENT_REQUESTS) + 1}/${Math.ceil(transcriptionPromises.length/MAX_CONCURRENT_REQUESTS)}`);
      }
      
      // Sort results by index to maintain correct order
      results.sort((a, b) => a.index - b.index);
      
      // Join all transcriptions
      const fullTranscription = results
        .map(result => result.text)
        .filter(text => text) // Remove any empty results
        .join(' ');
      
      // Clean up the temporary chunk files
      for (const chunkPath of chunkPaths) {
        try {
          fs.unlinkSync(chunkPath);
          console.error(`Removed temporary file: ${chunkPath}`);
        } catch (error) {
          console.error(`Error removing temp file ${chunkPath}: ${error.message}`);
        }
      }
      
      console.error(`Full transcription of all chunks completed`);
      return fullTranscription;
    }
  } catch (error) {
    console.error(`Error transcribing audio: ${error.message}`);
    throw error;
  }
}

// Helper function to process a YouTube video and return a properly formatted response
async function processYoutubeVideo(url) {
  try {
    // Download audio first
    console.error(`Processing YouTube video: ${url}`);
    await downloadAudio(url);
    
    // Then transcribe it
    const transcription = await audio2text();    
    return transcription;

  } catch (error) {
    console.error(`Error processing YouTube video: ${error.message}`);
    throw error;
  }
}

// Create mcp server instance
const mcpServer = new McpServer({
  name: "YouTube transcriber",
  version: "1.0",
  capabilities: {
      resources: {},
      tools: {},
  },    
});

// Register the tool with the McpServer
mcpServer.tool(  
  "transcribe_youtube",
  "Transcribe YouTube Video",
  {
    youtube_url: z.string().url().describe("YouTube video URL to transcribe"),
  },
  async ({youtube_url}) => {
    try {
      console.error("Extracted YouTube URL:", youtube_url);
      
      // Process the YouTube video
      const transcription = await processYoutubeVideo(youtube_url);
      
      // Return the transcription as proper MCP response format
      return {
        content: [
          {
            type: "text",
            text: transcription
          }
        ]
      };

    } catch (error) {
      console.error(`Error processing request: ${error.message}`);
      // Return error in proper MCP format
      return {
        content: [
          {
            type: "text",
            text: `Error: ${error.message}`
          }
        ],
        isError: true
      };
    }
  }
);

// Start the mcp server
async function main() {
  try {
    console.error("Initializing YouTube transcriber MCP Server...");
    
    const transport = new StdioServerTransport();
    console.error("Connecting to transport...");
    
    // Connect to the transport
    await mcpServer.connect(transport);
    console.error("YouTube transcriber MCP Server running on stdio");
    console.error("Available tools: transcribe_youtube");
    console.error("Waiting for requests...");
    
    // Keep the process alive
    process.on('SIGINT', async () => {
      console.error('Shutting down server...');
      await mcpServer.close();
      process.exit(0);
    });
    
    // Also handle process termination
    process.on('SIGTERM', async () => {
      console.error('Process terminated, shutting down server...');
      await mcpServer.close();
      process.exit(0);
    });
  } catch (error) {
    console.error("Error in main:", error);
    throw error;
  }
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});