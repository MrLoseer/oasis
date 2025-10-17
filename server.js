const express = require('express');
const app = express();
const http = require('http');
const server = http.createServer(app);
const { Server } = require("socket.io");
const io = new Server(server);
const axios = require('axios');
const fs = require('fs');
require('dotenv').config();

let surprises = [];
try {
    const surprisesData = fs.readFileSync('surprises.json', 'utf8');
    surprises = JSON.parse(surprisesData);
    console.log("Archivo de sorpresas cargado correctamente.");
} catch (error) { console.error("No se pudo leer el archivo surprises.json:", error); }

const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;

app.use(express.static('public'));

let appState = { queue: [], currentVideo: null, isPlaying: false, currentTime: 0, master: null, tasks: [] };
const chatColors = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#e67e22', '#1abc9c'];
const userColors = {};
let spotifyToken = null;

// =====================================
// 🔑 TOKEN DE SPOTIFY
// =====================================
async function getSpotifyToken() {
    if (spotifyToken && spotifyToken.expires_at > Date.now()) return spotifyToken.access_token;

    try {
        const response = await axios({
            method: 'post',
            url: 'https://accounts.spotify.com/api/token',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Authorization': 'Basic ' + (Buffer.from(SPOTIFY_CLIENT_ID + ':' + SPOTIFY_CLIENT_SECRET).toString('base64'))
            },
            data: 'grant_type=client_credentials'
        });
        spotifyToken = {
            access_token: response.data.access_token,
            expires_at: Date.now() + response.data.expires_in * 1000,
        };
        return spotifyToken.access_token;
    } catch (error) {
        console.error("Error al obtener el token de Spotify:", error.response ? error.response.data : error.message);
        return null;
    }
}

// =====================================
// 🎁 RUTAS Y ENDPOINTS
// =====================================
app.get('/surprise', (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const todaysSurprise = surprises.find(s => s.date === today);
    res.json(todaysSurprise || null);
});

app.get('/search', async (req, res) => {
    const query = req.query.q;
    if (!query) return res.status(400).json({ error: 'Debes especificar una búsqueda.' });
    try {
        const token = await getSpotifyToken();
        if (!token) throw new Error("No se pudo autenticar con Spotify.");

        const spotifyResponse = await axios.get('https://api.spotify.com/v1/search', {
            headers: { 'Authorization': `Bearer ${token}` },
            params: { q: query, type: 'track', limit: 1 }
        });

        const track = spotifyResponse.data.tracks.items[0];
        if (!track) return res.json({ results: [] });

        const youtubeQuery = `${track.name} ${track.artists[0].name}`;
        const youtubeResponse = await axios.get('https://www.googleapis.com/youtube/v3/search', {
            params: { part: 'snippet', q: youtubeQuery, key: YOUTUBE_API_KEY, type: 'video', maxResults: 5 }
        });

        const results = youtubeResponse.data.items.map(item => ({
            videoId: item.id.videoId,
            title: item.snippet.title
        }));

        res.json({ results });
    } catch (error) {
        console.error("Error en la búsqueda:", error.response ? error.response.data : error.message);
        res.status(500).json({ error: "Ocurrió un error en el servidor al buscar." });
    }
});

app.get('/', (req, res) => { res.sendFile(__dirname + '/index.html'); });

// =====================================
// 🎧 FUNCIÓN PARA CARGAR PLAYLISTS DE SPOTIFY
// =====================================
async function getSpotifyPlaylistTracks(playlistUrl) {
    const playlistIdMatch = playlistUrl.match(/playlist\/([a-zA-Z0-9]+)/);
    if (!playlistIdMatch) throw new Error("URL de playlist de Spotify inválida.");
    const playlistId = playlistIdMatch[1];

    const token = await getSpotifyToken();
    if (!token) throw new Error("No se pudo autenticar con Spotify.");

    const tracks = [];
    let nextUrl = `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100`;

    while (nextUrl) {
        const response = await axios.get(nextUrl, {
            headers: { 'Authorization': `Bearer ${token}` }
        });

        response.data.items.forEach(item => {
            if (item.track && item.track.name) {
                tracks.push({
                    name: item.track.name,
                    artist: item.track.artists.map(a => a.name).join(", ")
                });
            }
        });

        nextUrl = response.data.next;
    }

    console.log(`🎵 Playlist de Spotify cargada: ${tracks.length} canciones.`);
    return tracks;
}

async function searchYouTubeVideo(query) {
    try {
        const youtubeResponse = await axios.get('https://www.googleapis.com/youtube/v3/search', {
            params: { part: 'snippet', q: query, key: YOUTUBE_API_KEY, type: 'video', maxResults: 1 }
        });
        const item = youtubeResponse.data.items[0];
        return item ? { videoId: item.id.videoId, title: item.snippet.title } : null;
    } catch (error) {
        console.error("Error al buscar en YouTube:", error.response?.data || error.message);
        return null;
    }
}

// =====================================
// 🧩 SOCKET.IO
// =====================================
io.on('connection', (socket) => {
    console.log(`Alguien se ha conectado: ${socket.id}`);
    userColors[socket.id] = chatColors[Math.floor(Math.random() * chatColors.length)];
    if (!appState.master) { appState.master = socket.id; }
    socket.emit('sync-state', appState);
    io.emit('user-count-update', io.sockets.adapter.sids.size);

    socket.on('url-submitted', async (data) => {
        const url = data.url;

        try {
            if (url.includes("open.spotify.com/playlist")) {
                // 🟢 SPOTIFY PLAYLIST
                console.log(`🎧 Detectada playlist de Spotify: ${url}`);
                const tracks = await getSpotifyPlaylistTracks(url);
                for (const track of tracks) {
                    const ytResult = await searchYouTubeVideo(`${track.name} ${track.artist}`);
                    if (ytResult) appState.queue.push(ytResult);
                }
                io.emit('queue-update', appState.queue);
                if (!appState.currentVideo) playNextSongInQueue();
                socket.emit('new-message', {
                    sender: "Sistema 🎶",
                    text: `Playlist de Spotify añadida con ${tracks.length} canciones.`,
                    color: "#1DB954"
                });

            } else if (url.includes("list=")) {
                // 🔴 PLAYLIST DE YOUTUBE
                const playlistId = new URL(url).searchParams.get('list');
                const response = await axios.get('https://www.googleapis.com/youtube/v3/playlistItems', {
                    params: {
                        part: 'snippet',
                        playlistId,
                        key: YOUTUBE_API_KEY,
                        maxResults: 50
                    }
                });
                const videos = response.data.items.map(item => ({
                    videoId: item.snippet.resourceId.videoId,
                    title: item.snippet.title
                }));
                appState.queue.unshift(...videos);
                if (!appState.currentVideo) playNextSongInQueue();
                else io.emit('queue-update', appState.queue);

            } else {
                // 🔵 VIDEO INDIVIDUAL
                const videoId = data.videoId;
                if (videoId) {
                    appState.queue.unshift({ videoId, title: data.title });
                    if (!appState.currentVideo) playNextSongInQueue();
                    else io.emit('queue-update', appState.queue);
                }
            }
        } catch (error) {
            console.error("Error procesando URL:", error.message);
            socket.emit('new-message', {
                sender: "Sistema ⚠️",
                text: "Ocurrió un error al procesar el enlace.",
                color: "#e74c3c"
            });
        }
    });

    socket.on('add-to-queue', (video) => {
        appState.queue.unshift(video);
        if (!appState.currentVideo && appState.queue.length === 1) { playNextSongInQueue(); }
        else { io.emit('queue-update', appState.queue); }
    });

    socket.on('song-ended', () => { if (socket.id === appState.master) { playNextSongInQueue(); } });

    socket.on('skip-to-song', (data) => {
        if (socket.id === appState.master && data.index < appState.queue.length) {
            appState.queue = appState.queue.slice(data.index);
            playNextSongInQueue();
        }
    });

    socket.on('reorder-queue', (newQueue) => {
        if (socket.id === appState.master) {
            appState.queue = newQueue;
            io.emit('queue-update', appState.queue);
        }
    });

    socket.on('clear-queue', () => {
        if (socket.id === appState.master) {
            appState.queue = [];
            io.emit('queue-update', appState.queue);
        }
    });

    socket.on('state-change', (newState) => {
        appState = { ...appState, ...newState, master: socket.id };
        socket.broadcast.emit('state-update', appState);
    });

    socket.on('chat-message', (data) => {
        const senderName = data.name ? data.name : `Usuario ${socket.id.substring(0, 4)}`;
        io.emit('new-message', {
            sender: senderName,
            text: data.text,
            color: userColors[socket.id]
        });
    });

    socket.on('disconnect', () => {
        console.log(`Alguien se ha desconectado: ${socket.id}`);
        delete userColors[socket.id];
        if (appState.master === socket.id) { appState.master = null; }
        io.emit('user-count-update', io.sockets.adapter.sids.size);
    });
});

// =====================================
// 🔁 FUNCIÓN DE AUTOPLAY CORREGIDA
// =====================================
async function playNextSongInQueue() {
    if (appState.queue.length > 0) {
        const nextVideo = appState.queue.shift();
        appState.currentVideo = nextVideo;
        appState.isPlaying = true;
        appState.currentTime = 0;
        console.log(`🎵 Reproduciendo siguiente de la cola: ${nextVideo.title}`);
        io.emit('state-update', appState);
    } else if (appState.currentVideo) {
        try {
            console.log(`🔍 Buscando recomendación para: ${appState.currentVideo.videoId}`);
            const response = await axios.get('https://www.googleapis.com/youtube/v3/search', {
                params: {
                    part: 'snippet',
                    relatedToVideoId: appState.currentVideo.videoId,
                    type: 'video',
                    key: YOUTUBE_API_KEY,
                    maxResults: 5,
                    q: ''
                }
            });

            const recommendations = response.data.items;
            if (recommendations.length > 0) {
                const randomIndex = Math.floor(Math.random() * recommendations.length);
                const recommendedVideo = recommendations[randomIndex];
                const nextVideo = {
                    videoId: recommendedVideo.id.videoId,
                    title: recommendedVideo.snippet.title
                };
                appState.currentVideo = nextVideo;
                appState.isPlaying = true;
                appState.currentTime = 0;
                console.log(`🎶 Reproduciendo recomendación: ${nextVideo.title}`);
                io.emit('state-update', appState);
                io.emit('new-message', {
                    sender: "Sistema 🎧",
                    text: `Reproduciendo automáticamente: ${nextVideo.title}`,
                    color: "#9b59b6"
                });
            } else {
                console.warn("⚠️ No se encontraron recomendaciones.");
                appState.currentVideo = null;
                appState.isPlaying = false;
                io.emit('state-update', appState);
            }
        } catch (error) {
            console.error("❌ Error al buscar recomendación:", error.response?.data || error.message);
            if (appState.currentVideo?.title) {
                try {
                    const fallbackResponse = await axios.get('https://www.googleapis.com/youtube/v3/search', {
                        params: {
                            part: 'snippet',
                            q: appState.currentVideo.title,
                            key: YOUTUBE_API_KEY,
                            type: 'video',
                            maxResults: 5
                        }
                    });
                    const fallbackVideos = fallbackResponse.data.items;
                    if (fallbackVideos.length > 0) {
                        const randomIndex = Math.floor(Math.random() * fallbackVideos.length);
                        const fallbackVideo = fallbackVideos[randomIndex];
                        const nextVideo = {
                            videoId: fallbackVideo.id.videoId,
                            title: fallbackVideo.snippet.title
                        };
                        appState.currentVideo = nextVideo;
                        appState.isPlaying = true;
                        appState.currentTime = 0;
                        console.log(`🎶 Reproduciendo alternativa: ${nextVideo.title}`);
                        io.emit('state-update', appState);
                        io.emit('new-message', {
                            sender: "Sistema 🎧",
                            text: `Reproduciendo automáticamente: ${nextVideo.title}`,
                            color: "#9b59b6"
                        });
                        return;
                    }
                } catch (fallbackError) {
                    console.error("❌ Error en fallback:", fallbackError.message);
                }
            }
            appState.currentVideo = null;
            appState.isPlaying = false;
            io.emit('state-update', appState);
        }
    } else {
        appState.currentVideo = null;
        appState.isPlaying = false;
        io.emit('state-update', appState);
    }
}

// =====================================
// 🚀 INICIAR SERVIDOR
// =====================================
const PORT = 3000;
server.listen(PORT, () => {
    console.log(`Oasis sonando en http://localhost:${PORT}`);
});
