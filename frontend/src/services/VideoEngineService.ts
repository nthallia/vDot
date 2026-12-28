import { VideoEngineCommand, VideoEngineEvent } from "../types";

type EventCallback = (data: any) => void;

// Read port dynamically to handle backend restarts
async function getBackendPort(): Promise<string> {
  try {
    // Fallback for development: fetch from dev server
    const response = await fetch("/src/port.txt?t=" + Date.now());
    if (response.ok) {
      return (await response.text()).trim();
    }
  } catch (e) {
    // Ignore errors
  }

  // Final fallback - use a default port range
  return "61025";
}

export class VideoEngineService {
  private ws: WebSocket | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 5;
  private reconnectTimeout: number | null = null;
  private eventListeners: Map<string, EventCallback[]> = new Map();
  private isConnecting = false;
  private wasEverConnected = false; // Track if we ever successfully connected

  constructor() {
    // The desktop app uses the Rust renderer and the preview in the page. The socket is only for
    // running the page in a normal browser during development.
    if ((window as any).__TAURI__?.core) return;

    setTimeout(() => this.connect(), 1000);
  }

  private async connect() {
    if (
      this.isConnecting ||
      (this.ws && this.ws.readyState === WebSocket.OPEN)
    ) {
      return;
    }

    this.isConnecting = true;

    try {
      const port = await getBackendPort();
      const url = `ws://localhost:${port}`;
      this.ws = new WebSocket(url);

      this.ws.onopen = () => {
        this.reconnectAttempts = 0;
        this.isConnecting = false;
        this.wasEverConnected = true;
        this.emit("connected", {});
      };

      this.ws.onmessage = (event) => {
        try {
          const message: VideoEngineEvent = JSON.parse(event.data);
          this.handleMessage(message);
        } catch (error) {
          console.error("[VideoEngine] Failed to parse message:", error);
        }
      };

      this.ws.onerror = (_error) => {
        // Suppress error logging - connection is optional
        this.isConnecting = false;
        // Don't emit error to avoid console spam
      };

      this.ws.onclose = () => {
        this.isConnecting = false;
        // Only emit disconnected if we were actually connected before
        // This prevents false "disconnected" events from failed connection attempts
        if (this.wasEverConnected) {
          this.emit("disconnected", {});
        }
        this.attemptReconnect();
      };
    } catch (error) {
      // Suppress error - backend is optional
      this.isConnecting = false;
      this.attemptReconnect();
    }
  }

  private attemptReconnect() {
    if (this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;

      if (this.reconnectTimeout) {
        clearTimeout(this.reconnectTimeout);
      }

      // Quietly retry in background
      this.reconnectTimeout = window.setTimeout(() => {
        this.connect();
      }, 3000); // Increased interval to reduce load
    } else {
      this.emit("maxReconnectAttemptsReached", {});
    }
  }

  private handleMessage(message: VideoEngineEvent) {

    switch (message.type) {
      case "FRAME_READY":
        this.emit("frameReady", message.payload);
        break;
      case "PLAYBACK_STATE":
        this.emit("playbackState", message.payload);
        break;
      case "SHARED_MEMORY_READY":
        this.emit("sharedMemoryReady", message.payload);
        break;
      case "ERROR":
        this.emit("error", message.payload);
        break;
      case "CLIP_ADDED":
        this.emit("clipAdded", message.payload);
        break;
      case "PROJECT_LOADED":
        this.emit("projectLoaded", message.payload);
        break;
      case "VIDEO_LOADED":
        this.emit("videoLoaded", message.payload);
        break;
      case "CLIP_INFO":
        this.emit("clipInfo", message.payload);
        break;
      case "RENDER_STARTED":
        this.emit("RENDER_STARTED", message.payload);
        break;
      case "RENDER_PROGRESS":
        this.emit("RENDER_PROGRESS", message.payload);
        break;
      case "RENDER_COMPLETE":
        this.emit("RENDER_COMPLETE", message.payload);
        break;
      case "RENDER_ERROR":
        this.emit("RENDER_ERROR", message.payload);
        break;
      case "TIME_UPDATE":
        this.emit("timeUpdate", message.payload);
        break;
      default:
        console.warn("[VideoEngine] Unknown message type:", message.type);
    }
  }

  public on(event: string, callback: EventCallback) {
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, []);
    }
    this.eventListeners.get(event)!.push(callback);
  }

  public off(event: string, callback: EventCallback) {
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      const index = listeners.indexOf(callback);
      if (index > -1) {
        listeners.splice(index, 1);
      }
    }
  }

  private emit(event: string, data: any) {
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      listeners.forEach((callback) => callback(data));
    }
  }

  public sendCommand(type: string, payload: any = {}) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      const command: VideoEngineCommand = { type, payload };
      this.ws.send(JSON.stringify(command));
    } else {
      // Silently ignore - backend is optional
      // Commands will only work if backend is connected
    }
  }

  public play(startTime: number = 0) {
  }

  public pause() {
  }

  public seek(timestamp: number) {
  }

  public addClip(clipPath: string, trackIndex: number, startTime: number) {
    this.sendCommand("ADD_CLIP", { clipPath, trackIndex, startTime });
  }

  public syncClip(clip: {
    id: string;
    filePath: string;
    startTime: number;
    endTime: number;
    duration: number;
    trackIndex: number;
    trimStartTime?: number;
    effects?: any[];
    isAudioClip?: boolean;
    audioTrack?: number;
    volume?: number;
  }) {
    // Audio playback is now handled entirely by HTML5 Audio API in PreviewPanel
    // Only sync video clips (which may have embedded audio via linkedClipId)
    if (clip.isAudioClip) {
      return; // Audio playback handled by HTML5 Audio API in PreviewPanel
    }

    this.sendCommand("ADD_CLIP", {
      clipId: clip.id,
      clipPath: clip.filePath,
      trackIndex: clip.trackIndex,
      startTime: clip.startTime,
      duration: clip.endTime - clip.startTime,
      trimStartTime: clip.trimStartTime || 0,
      // Include audio properties
      isAudioClip: clip.isAudioClip || false,
      audioTrack: clip.audioTrack,
      volume: clip.volume,
    });
  }

  public removeClip(clipId: string) {
    this.sendCommand("REMOVE_CLIP", { clipId });
  }

  public applyTransition(
    clipId: string,
    transitionType: string,
    duration: number,
  ) {
    this.sendCommand("APPLY_TRANSITION", { clipId, transitionType, duration });
  }

  public getClipInfo(filePath: string) {
    this.sendCommand("GET_CLIP_INFO", { filePath });
  }

  public isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public disconnect() {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

// Singleton instance - use global to survive HMR (Hot Module Replacement)
// This prevents creating multiple instances when Vite hot-reloads the module
declare global {
  var __videoEngineInstance: VideoEngineService | undefined;
}

if (!globalThis.__videoEngineInstance) {
  globalThis.__videoEngineInstance = new VideoEngineService();
}

export function getVideoEngine(): VideoEngineService {
  return globalThis.__videoEngineInstance!;
}
