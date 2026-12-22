// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import Cairo from 'cairo';

import {
    Atk,
    Clutter,
    Gio,
    GLib,
    GObject,
    GdkPixbuf,
    Mtk,
    Pango,
    Shell,
    St,
} from './dependencies/gi.js';

import {
    BoxPointer,
    Main,
    PopupMenu,
    Slider,
} from './dependencies/shell/ui.js';

import {
    Docking,
    Utils,
} from './imports.js';

import {Extension} from './dependencies/shell/extensions/extension.js';

// Use __ () and N__() for the extension gettext domain, and reuse
// the shell domain with the default _() and N_()
const {gettext: __} = Extension;

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_INTERFACE = 'org.mpris.MediaPlayer2.Player';
const ROOT_INTERFACE = 'org.mpris.MediaPlayer2';

const POSITION_POLL_INTERVAL = 1000;
const ART_DECODE_SIZE = 512;
const POPUP_ART_SIZE = 276;
const POPUP_ART_RADIUS = 14;
const POPUP_WIDTH = 276;

const HOVER_PREVIEW_SHOW_DELAY = 300;
const HOVER_PREVIEW_HIDE_DELAY = 300;
const PROGRESS_REFRESH_INTERVAL = 250;

const MPRIS_METHOD_TIMEOUT = 2000;
const MPRIS_PROPERTY_TIMEOUT = 1500;
const VIDEO_FRAME_TIMEOUT = 15000;

const VIDEO_EXTENSIONS = new Set([
    '3gp', '3g2', 'asf', 'avi', 'divx', 'f4v', 'flv', 'm2ts', 'm4v',
    'mkv', 'mov', 'mp4', 'mpe', 'mpeg', 'mpg', 'mts', 'ogm', 'ogv',
    'rm', 'rmvb', 'ts', 'vob', 'webm', 'wmv',
]);

const AUDIO_EXTENSIONS = new Set([
    'aac', 'ac3', 'aiff', 'alac', 'ape', 'flac', 'm4a', 'm4b', 'mid',
    'midi', 'mka', 'mp2', 'mp3', 'mpc', 'oga', 'ogg', 'opus', 'ra',
    'wav', 'wma', 'wv',
]);

const IMAGE_EXTENSIONS = new Set([
    'avif', 'bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'tif',
    'tiff', 'webp',
]);

export const MediaDisplay = Object.freeze({
    SQUARE: 0,
    ROUND: 1,
    DISABLED: 2,
});

const BROWSER_KEYWORDS = [
    'firefox', 'librewolf', 'waterfox', 'chromium', 'chrome', 'brave',
    'microsoft-edge', 'msedge', 'edge', 'opera', 'vivaldi', 'epiphany',
    'falkon', 'qutebrowser', 'midori', 'tor-browser', 'tor browser',
    'zen-browser', 'zen browser', 'floorp', 'browser',
];

const VIDEO_PLAYER_KEYWORDS = [
    'vlc', 'mpv', 'celluloid', 'totem', 'haruna', 'smplayer',
    'dragonplayer', 'dragon player', 'kodi', 'parole', 'mplayer',
    'clapper', 'showtime', 'kaffeine', 'bomi', 'hypnotix',
];

function isMprisPlayerName(name) {
    return name === MPRIS_PREFIX || name.startsWith(`${MPRIS_PREFIX}.`);
}

function nowMs() {
    return GLib.get_monotonic_time() / 1000;
}

function variantToString(variant, fallback = '') {
    if (!variant)
        return fallback;

    try {
        const value = variant.recursiveUnpack();
        if (value === null || value === undefined)
            return fallback;
        if (typeof value === 'string')
            return value;
        if (typeof value === 'number' || typeof value === 'bigint' ||
            typeof value === 'boolean')
            return String(value);
    } catch {
        // Ignore invalid player values and use the fallback.
    }

    return fallback;
}

function variantToBool(variant, fallback) {
    if (!variant)
        return fallback;

    try {
        const value = variant.recursiveUnpack();
        if (typeof value === 'boolean')
            return value;
    } catch {
        // Ignore invalid player values and use the fallback.
    }

    return fallback;
}

function textValue(value) {
    if (value === null || value === undefined)
        return '';
    if (typeof value === 'string')
        return value.trim();
    if (typeof value === 'number' || typeof value === 'bigint')
        return String(value).trim();
    return '';
}

function parseMetadata(proxy) {
    const metadata = {
        title: '',
        artist: '',
        album: '',
        artUrl: '',
        url: '',
        trackId: '',
        lengthMs: 0,
        trackKey: '',
    };

    let changed;
    try {
        changed = proxy.get_cached_property('Metadata')?.recursiveUnpack();
    } catch {
        return metadata;
    }

    if (!changed || typeof changed !== 'object')
        return metadata;

    metadata.title = textValue(changed['xesam:title']);
    metadata.album = textValue(changed['xesam:album']);
    metadata.artUrl = textValue(changed['mpris:artUrl']);
    metadata.url = textValue(changed['xesam:url']);
    metadata.trackId = textValue(changed['mpris:trackid']);

    const artists = changed['xesam:artist'];
    if (Array.isArray(artists))
        metadata.artist = artists.map(textValue).filter(Boolean).join(', ');
    else
        metadata.artist = textValue(artists);

    const lengthUs = Number(changed['mpris:length']);
    if (Number.isFinite(lengthUs) && lengthUs > 0)
        metadata.lengthMs = lengthUs / 1000;

    metadata.trackKey = [
        metadata.trackId,
        metadata.title,
        metadata.artist,
        metadata.album,
        metadata.url,
        String(metadata.lengthMs),
    ].join('\u0000');

    return metadata;
}

function formatDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
        milliseconds = 0;

    const totalSeconds = Math.floor(milliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0)
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

    return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function clamp01(value) {
    if (!Number.isFinite(value))
        return 0;
    return Math.max(0, Math.min(1, value));
}

function localPathFromLocation(location) {
    if (!location)
        return '';

    if (location.startsWith('/'))
        return location;

    try {
        if (/^file:/i.test(location)) {
            const path = Gio.File.new_for_uri(location).get_path();
            if (path)
                return path;
        }
    } catch {
        // Ignore malformed file URIs.
    }

    return '';
}

function fileFromLocation(location) {
    if (!location)
        return null;

    try {
        if (location.startsWith('/'))
            return Gio.File.new_for_path(location);
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(location))
            return Gio.File.new_for_uri(location);
    } catch {
        // Ignore malformed locations.
    }

    return null;
}

function extensionForPath(path) {
    if (!path)
        return '';

    const base = String(path).split(/[\\/]/).pop() ?? '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1)
        return '';

    return base.slice(dot + 1).toLowerCase();
}

function isVideoFilePath(path) {
    return VIDEO_EXTENSIONS.has(extensionForPath(path));
}

function isAudioFilePath(path) {
    return AUDIO_EXTENSIONS.has(extensionForPath(path));
}

function isImageFilePath(path) {
    return IMAGE_EXTENSIONS.has(extensionForPath(path));
}

function metadataHasIdentity(metadata) {
    // A track id alone is not a displayable identity: players may keep or
    // rotate it while clearing all other fields when playback stops.
    return !!(metadata.title || metadata.artist || metadata.album ||
        metadata.artUrl || metadata.url);
}

function cleanupTempFrame(tmpDir, tmpPath = null) {
    if (tmpPath) {
        try {
            GLib.unlink(tmpPath);
        } catch {
            // Ignore temporary-file cleanup errors.
        }
    }
    if (tmpDir) {
        try {
            GLib.rmdir(tmpDir);
        } catch {
            // Ignore temporary-directory cleanup errors.
        }
    }
}

function getIconGeometry(iconSize, style = 'square') {
    const padding = Math.max(1, iconSize * 0.02);
    const stroke = Math.max(2, iconSize * 0.075);
    const gap = Math.max(1, iconSize * 0.015);
    const ringSize = Math.max(1, iconSize - 2 * padding - stroke);
    const artSize = Math.max(1, ringSize - stroke - 2 * gap);
    const isRound = style === 'round';

    return {
        padding,
        stroke,
        gap,
        ringSize,
        artSize,
        ringRadius: ringSize / 2,
        artRadius: artSize / 2,
        ringCornerRadius: isRound ? ringSize / 2 : ringSize * 0.2,
        artCornerRadius: isRound ? artSize / 2 : artSize * 0.2,
    };
}

function pixbufToCairoSurface(pixbuf) {
    let tmpDir = null;
    let tmpPath = null;
    try {
        tmpDir = GLib.dir_make_tmp('d2d-art-XXXXXX');
        tmpPath = GLib.build_filenamev([tmpDir, 'art.png']);
        pixbuf.savev(tmpPath, 'png', [], []);
        return Cairo.ImageSurface.createFromPNG(tmpPath);
    } catch {
        return null;
    } finally {
        if (tmpPath) {
            try {
                GLib.unlink(tmpPath);
            } catch {
                // Ignore temporary-file cleanup errors.
            }
        }
        if (tmpDir) {
            try {
                GLib.rmdir(tmpDir);
            } catch {
                // Ignore temporary-directory cleanup errors.
            }
        }
    }
}

function drawCover(cr, surface, width, height) {
    const surfaceWidth = surface.getWidth();
    const surfaceHeight = surface.getHeight();
    if (!surfaceWidth || !surfaceHeight)
        return;

    const scale = Math.max(width / surfaceWidth, height / surfaceHeight);
    const drawWidth = surfaceWidth * scale;
    const drawHeight = surfaceHeight * scale;

    cr.save();
    cr.translate((width - drawWidth) / 2, (height - drawHeight) / 2);
    cr.scale(scale, scale);
    cr.setSourceSurface(surface, 0, 0);
    cr.paint();
    cr.restore();
}

function roundedRectPath(cr, x, y, width, height, radius) {
    radius = Math.max(0, Math.min(radius, Math.min(width, height) / 2));

    cr.newSubPath();
    if (radius <= 0) {
        cr.rectangle(x, y, width, height);
        return;
    }

    cr.moveTo(x + radius, y);
    cr.lineTo(x + width - radius, y);
    cr.arc(x + width - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.lineTo(x + width, y + height - radius);
    cr.arc(x + width - radius, y + height - radius, radius, 0, Math.PI / 2);
    cr.lineTo(x + radius, y + height);
    cr.arc(x + radius, y + height - radius, radius, Math.PI / 2, Math.PI);
    cr.lineTo(x, y + radius);
    cr.arc(x + radius, y + radius, radius, Math.PI, Math.PI * 3 / 2);
    cr.closePath();
}

function roundedRectProgressPath(cr, x, y, width, height, radius) {
    radius = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
    const topCenterX = x + width / 2;

    cr.newSubPath();
    cr.moveTo(topCenterX, y);
    if (radius <= 0) {
        cr.lineTo(x + width, y);
        cr.lineTo(x + width, y + height);
        cr.lineTo(x, y + height);
        cr.lineTo(x, y);
        cr.lineTo(topCenterX, y);
        cr.closePath();
        return;
    }

    cr.lineTo(x + width - radius, y);
    cr.arc(x + width - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.lineTo(x + width, y + height - radius);
    cr.arc(x + width - radius, y + height - radius, radius, 0, Math.PI / 2);
    cr.lineTo(x + radius, y + height);
    cr.arc(x + radius, y + height - radius, radius, Math.PI / 2, Math.PI);
    cr.lineTo(x, y + radius);
    cr.arc(x + radius, y + radius, radius, Math.PI, Math.PI * 3 / 2);
    cr.lineTo(topCenterX, y);
    cr.closePath();
}

function roundedRectPerimeter(width, height, radius) {
    radius = Math.max(0, Math.min(radius, Math.min(width, height) / 2));
    return 2 * (width - 2 * radius) + 2 * (height - 2 * radius) +
        2 * Math.PI * radius;
}

/**
 * A stable pseudo-app marker for the media item. Keeping the same object
 * instance avoids recreating the media item on every position update.
 */
export class MediaPlayerMarker {
    constructor(manager) {
        this._manager = manager;
        this.isMediaPlayer = true;
        this._id = 'dash-to-dock-plus-media-player';
    }

    get_id() {
        return this._id;
    }

    get_name() {
        const active = this._manager.active;
        return active?.title || active?.appName || __('Media player');
    }
}

/**
 * Tracks MPRIS players on the session bus and exposes the most recently
 * playing one to the dock icon and popup.
 */
export const MediaManager = GObject.registerClass({
    Signals: {
        'changed': {},
        'art-changed': {},
        'position-changed': {},
    },
}, class MediaManager extends GObject.Object {
    _init() {
        super._init();

        this._players = new Map();
        this._order = [];
        this._activeRecord = null;
        this._lastStateKey = '';
        this._destroyed = false;
        this._settings = Docking.DockManager.settings;
        this._ignoreSettingsSignalIds = [
            this._settings.connect('changed::media-player-ignore-video',
                () => this._updateActive()),
            this._settings.connect('changed::media-player-ignore-browser',
                () => this._updateActive()),
        ];

        this._positionMs = 0;
        this._positionTimestamp = nowMs();
        this._positionTimeoutId = 0;
        this._positionFetchInFlight = false;
        this._positionGeneration = 0;

        this._artPixbuf = null;
        this._artSurface = null;
        this._artSource = '';
        this._artRequestKey = '';
        this._artLoadingKey = '';
        this._artLoadingBusName = '';
        this._artUrl = '';
        this._artCancellable = null;
        this._artSubprocess = null;
        this._artGeneration = 0;

        this._ownerSignalId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _iface, _signal, parameters) => {
                this._onNameOwnerChanged(parameters);
            });
        GLib.Source.set_name_by_id(this._ownerSignalId,
            '[dash-to-dock-plus] mpris name owner');

        this._listPlayers();
    }

    get active() {
        const record = this._activeRecord;
        if (!record || !record.hasPlayed)
            return null;

        return {
            busName: record.busName,
            status: record.status,
            title: record.metadata.title,
            artist: record.metadata.artist,
            album: record.metadata.album,
            artUrl: record.metadata.artUrl,
            url: record.metadata.url,
            trackId: record.metadata.trackId,
            lengthMs: record.metadata.lengthMs,
            appName: record.appName,
            appIcon: record.appIcon,
            appKey: record.appKey,
            canControl: record.canControl,
            canSeek: record.canSeek,
            canGoNext: record.canGoNext,
            canGoPrevious: record.canGoPrevious,
            canPlay: record.canPlay,
            canPause: record.canPause,
        };
    }

    get length() {
        return this._activeRecord?.metadata.lengthMs ?? 0;
    }

    get position() {
        if (!this._activeRecord)
            return 0;

        let position = this._positionMs;
        if (this._activeRecord.status === 'Playing')
            position += Math.max(0, nowMs() - this._positionTimestamp);

        const length = this.length;
        if (length > 0)
            position = Math.min(position, length);

        return Math.max(0, position);
    }

    get artPixbuf() {
        return this._artPixbuf;
    }

    get artSurface() {
        return this._artSurface;
    }

    get artSource() {
        return this._artSource;
    }

    playPause() {
        const record = this._activeRecord;
        if (!record?.canControl)
            return;

        this._callPlayer(record, 'PlayPause');
    }

    next() {
        const record = this._activeRecord;
        if (!record?.canControl || !record.canGoNext)
            return;

        this._callPlayer(record, 'Next');
    }

    previous() {
        const record = this._activeRecord;
        if (!record?.canControl || !record.canGoPrevious)
            return;

        this._callPlayer(record, 'Previous');
    }

    seekTo(positionMs) {
        const record = this._activeRecord;
        if (!record?.canControl || !record.canSeek)
            return;

        const length = record.metadata.lengthMs;
        if (!(length > 0))
            return;

        const target = Math.max(0, Math.min(Number(positionMs) || 0, length));
        const previousPosition = this.position;
        const targetUs = Math.round(target * 1000);

        this._positionMs = target;
        this._positionTimestamp = nowMs();
        this.emit('position-changed');

        const revert = () => {
            if (this._destroyed || record !== this._activeRecord)
                return;

            this._positionMs = previousPosition;
            this._positionTimestamp = nowMs();
            this.emit('position-changed');
        };

        const seekRelative = onError => {
            const deltaUs = targetUs - Math.round(previousPosition * 1000);
            if (deltaUs === 0)
                return;

            this._callPlayer(record, 'Seek',
                new GLib.Variant('(x)', [deltaUs]), onError);
        };

        const trackId = record.metadata.trackId;
        if (trackId.startsWith('/')) {
            this._callPlayer(record, 'SetPosition',
                new GLib.Variant('(ox)', [trackId, targetUs]),
                () => seekRelative(revert));
        } else {
            seekRelative(revert);
        }
    }

    _listPlayers() {
        Gio.DBus.session.call(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'ListNames',
            null,
            new GLib.VariantType('(as)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                if (this._destroyed)
                    return;

                try {
                    const [names] = connection.call_finish(result).recursiveUnpack();
                    names.filter(isMprisPlayerName)
                        .forEach(name => this._addPlayer(name));
                } catch {
                    // The session bus may not be available in some test modes.
                }
            });
    }

    _onNameOwnerChanged(parameters) {
        if (this._destroyed)
            return;

        try {
            const [name, oldOwner, newOwner] = parameters.recursiveUnpack();
            if (!isMprisPlayerName(name))
                return;

            if (newOwner) {
                if (oldOwner)
                    this._removePlayer(name);
                if (!this._players.has(name))
                    this._addPlayer(name);
            } else {
                this._removePlayer(name);
            }
        } catch {
            // Ignore malformed bus notifications.
        }
    }

    _addPlayer(busName) {
        if (this._destroyed || this._players.has(busName))
            return;

        const record = {
            busName,
            proxy: null,
            propertiesSignalId: 0,
            gSignalId: 0,
            status: '',
            initialized: false,
            hasPlayed: false,
            metadata: parseMetadata({get_cached_property: () => null}),
            canControl: true,
            canSeek: true,
            canGoNext: true,
            canGoPrevious: true,
            canPlay: true,
            canPause: true,
            desktopEntry: '',
            identity: '',
            appIcon: Gio.ThemedIcon.new('audio-x-generic-symbolic'),
            appName: '',
            appId: '',
            appCategories: [],
            appKey: 0,
            videoFrame: null,
        };

        this._players.set(busName, record);
        this._order.push(busName);

        this._readPlayerIdentity(record);

        Gio.DBusProxy.new(
            Gio.DBus.session,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null,
            busName,
            MPRIS_PATH,
            PLAYER_INTERFACE,
            null,
            (_source, result) => {
                if (this._destroyed || this._players.get(busName) !== record)
                    return;

                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_finish(result);
                } catch {
                    this._removePlayer(busName);
                    return;
                }

                record.proxy = proxy;
                record.propertiesSignalId = proxy.connect(
                    'g-properties-changed', () => {
                        this._refreshPlayer(record);
                    });
                record.gSignalId = proxy.connect(
                    'g-signal', (_proxy, _sender, signalName, parameters) => {
                        if (signalName === 'Seeked')
                            this._onSeeked(record, parameters);
                    });

                // A player may acquire its bus name just before exporting its
                // object path; retry the optional root-interface identity
                // lookup once the player proxy exists.
                if (!record.desktopEntry && !record.identity)
                    this._readPlayerIdentity(record);

                this._refreshPlayer(record);
            });
    }

    _readPlayerIdentity(record) {
        Gio.DBus.session.call(
            record.busName,
            MPRIS_PATH,
            'org.freedesktop.DBus.Properties',
            'GetAll',
            new GLib.Variant('(s)', [ROOT_INTERFACE]),
            new GLib.VariantType('(a{sv})'),
            Gio.DBusCallFlags.NONE,
            MPRIS_PROPERTY_TIMEOUT,
            null,
            (connection, result) => {
                if (this._destroyed || this._players.get(record.busName) !== record)
                    return;

                try {
                    const [properties] = connection.call_finish(result)
                        .recursiveUnpack();
                    record.desktopEntry = textValue(properties?.DesktopEntry);
                    record.identity = textValue(properties?.Identity);
                } catch {
                    // The optional root interface may be unavailable.
                }

                this._resolvePlayerApp(record);
                record.appKey++;
                this._updateActive();
            });
    }

    _resolvePlayerApp(record) {
        const appSystem = Shell.AppSystem.get_default();
        const fallbackName = record.identity || record.desktopEntry ||
            __('Media player');

        const detailsFromApp = (app, appInfo = null) => {
            const info = appInfo ?? app?.get_app_info?.() ?? null;
            let categories = '';
            try {
                categories = info?.get_categories?.() ?? '';
            } catch {
                // Some application info objects do not expose categories.
            }

            return {
                appIcon: app?.icon ?? app?.get_icon?.() ??
                    info?.get_icon?.() ??
                    Gio.ThemedIcon.new('audio-x-generic-symbolic'),
                appName: app?.get_name?.() || info?.get_display_name?.() ||
                    fallbackName,
                appId: app?.get_id?.() || info?.get_id?.() ||
                    record.desktopEntry || record.busName,
                appCategories: String(categories).split(';')
                    .map(category => category.trim())
                    .filter(Boolean),
            };
        };

        const ids = [];
        if (record.desktopEntry) {
            const entry = record.desktopEntry;
            ids.push(entry.endsWith('.desktop') ? entry : `${entry}.desktop`);
            if (entry.endsWith('.desktop'))
                ids.push(entry.slice(0, -'.desktop'.length));
            else
                ids.push(entry);
        }

        for (const id of ids) {
            const app = appSystem.lookup_app(id);
            if (app)
                return Object.assign(record, detailsFromApp(app));

            try {
                const appInfo = Gio.DesktopAppInfo.new(id);
                if (!appInfo)
                    continue;

                const appFromInfo = appSystem.lookup_app(appInfo.get_id());
                if (appFromInfo)
                    return Object.assign(record,
                        detailsFromApp(appFromInfo, appInfo));

                return Object.assign(record, detailsFromApp(null, appInfo));
            } catch {
                // Try the next desktop id candidate.
            }
        }

        const needle = record.identity.toLowerCase();
        if (needle) {
            const matches = app =>
                app.get_name()?.toLowerCase() === needle ||
                app.get_id()?.replace(/\.desktop$/, '').toLowerCase() === needle;

            let app = appSystem.get_running().find(matches);

            if (!app) {
                try {
                    app = appSystem.get_installed().find(matches);
                } catch {
                    // Some environments do not expose the installed app list.
                }
            }

            if (app)
                return Object.assign(record, detailsFromApp(app));
        }

        record.appIcon = Gio.ThemedIcon.new('audio-x-generic-symbolic');
        record.appName = fallbackName;
        record.appId = record.desktopEntry || record.busName;
        record.appCategories = [];
    }

    _playerHaystack(record) {
        return [
            record.appId,
            record.desktopEntry,
            record.identity,
            record.appName,
            record.busName,
        ].filter(Boolean).join(' ').toLowerCase();
    }

    _isBrowserPlayer(record) {
        if (record.appCategories.some(category =>
            category.toLowerCase() === 'webbrowser'))
            return true;

        const haystack = this._playerHaystack(record);
        return BROWSER_KEYWORDS.some(keyword => haystack.includes(keyword));
    }

    _isVideoPlayer(record) {
        if (record.appCategories.some(category => {
            const normalized = category.toLowerCase();
            return normalized === 'video' || normalized === 'videoplayer' ||
                normalized === 'tv';
        }))
            return true;

        const haystack = this._playerHaystack(record);
        return VIDEO_PLAYER_KEYWORDS.some(keyword =>
            haystack.includes(keyword));
    }

    _isPlayerIgnored(record) {
        if (!this._settings || !record)
            return false;

        return (this._settings.mediaPlayerIgnoreVideo &&
            this._isVideoPlayer(record)) ||
            (this._settings.mediaPlayerIgnoreBrowser &&
            this._isBrowserPlayer(record));
    }

    _isVideoFrameEligible(record) {
        if (!this._settings || !record)
            return false;

        return (this._isVideoPlayer(record) &&
                !this._settings.mediaPlayerIgnoreVideo) ||
            (this._isBrowserPlayer(record) &&
                !this._settings.mediaPlayerIgnoreBrowser);
    }

    _refreshPlayer(record) {
        if (this._destroyed || !record.proxy ||
            this._players.get(record.busName) !== record)
            return;

        const proxy = record.proxy;
        const oldStatus = record.status;
        const status = variantToString(
            proxy.get_cached_property('PlaybackStatus'), 'Stopped');
        const wasInitialized = record.initialized;

        record.status = status;
        record.metadata = parseMetadata(proxy);
        record.canControl = variantToBool(
            proxy.get_cached_property('CanControl'), true);
        record.canSeek = variantToBool(
            proxy.get_cached_property('CanSeek'), true);
        record.canGoNext = variantToBool(
            proxy.get_cached_property('CanGoNext'), true);
        record.canGoPrevious = variantToBool(
            proxy.get_cached_property('CanGoPrevious'), true);
        record.canPlay = variantToBool(
            proxy.get_cached_property('CanPlay'), true);
        record.canPause = variantToBool(
            proxy.get_cached_property('CanPause'), true);
        record.initialized = true;

        if (status === 'Playing') {
            record.hasPlayed = true;
            if (!wasInitialized || oldStatus !== 'Playing')
                this._promotePlayer(record.busName);
        }

        this._updateActive();
    }

    _promotePlayer(busName) {
        const index = this._order.indexOf(busName);
        if (index === 0)
            return;

        if (index > 0)
            this._order.splice(index, 1);
        this._order.unshift(busName);
    }

    _updateActive() {
        // Prefer a player that is currently playing, but keep showing the
        // media launcher for any compatible player that has played at least
        // once until that player leaves the session bus.
        let active = null;
        for (const busName of this._order) {
            const record = this._players.get(busName);
            if (record?.proxy && record.hasPlayed &&
                !this._isPlayerIgnored(record) &&
                record.status === 'Playing') {
                active = record;
                break;
            }
        }
        if (!active) {
            for (const busName of this._order) {
                const record = this._players.get(busName);
                if (record?.proxy && record.hasPlayed &&
                    !this._isPlayerIgnored(record)) {
                    active = record;
                    break;
                }
            }
        }

        const previous = this._activeRecord;
        const activeChanged = active !== previous;
        this._activeRecord = active;
        const isPlaying = active?.status === 'Playing';

        if (activeChanged) {
            this._resetPosition();
            if (isPlaying)
                this._startPositionPolling();
            else
                this._stopPositionPolling();
        } else if (active) {
            if (isPlaying && !this._positionTimeoutId)
                this._startPositionPolling();
            else if (!isPlaying && this._positionTimeoutId)
                this._stopPositionPolling();
        }

        this._updateArt(active);

        const stateKey = this._activeStateKey(active);
        if (stateKey !== this._lastStateKey) {
            this._lastStateKey = stateKey;
            this.emit('changed');
        }
    }

    _activeStateKey(active) {
        if (!active)
            return '';

        return [
            active.busName,
            active.status,
            active.metadata.trackKey,
            active.metadata.title,
            active.metadata.artist,
            active.metadata.album,
            active.metadata.artUrl,
            active.metadata.url,
            active.metadata.lengthMs,
            active.canControl,
            active.canSeek,
            active.canGoNext,
            active.canGoPrevious,
            active.canPlay,
            active.canPause,
            active.appName,
            active.appKey,
        ].join('\u001f');
    }

    _removePlayer(busName) {
        const record = this._players.get(busName);
        if (!record)
            return;

        if (record.propertiesSignalId && record.proxy)
            record.proxy.disconnect(record.propertiesSignalId);
        if (record.gSignalId && record.proxy)
            record.proxy.disconnect(record.gSignalId);

        record.propertiesSignalId = 0;
        record.gSignalId = 0;
        record.proxy = null;

        this._players.delete(busName);
        const index = this._order.indexOf(busName);
        if (index !== -1)
            this._order.splice(index, 1);

        if (record === this._activeRecord) {
            this._activeRecord = null;
            this._resetPosition();
            this._stopPositionPolling();
            this._updateArt(null);
        }

        this._updateActive();
    }

    _callPlayer(record, method, parameters = null, onError = null) {
        if (!record?.proxy)
            return;

        record.proxy.call(
            method,
            parameters,
            Gio.DBusCallFlags.NONE,
            MPRIS_METHOD_TIMEOUT,
            null,
            (proxy, result) => {
                if (this._destroyed)
                    return;

                try {
                    proxy.call_finish(result);
                } catch {
                    if (this._players.get(record.busName) === record)
                        onError?.();
                }
            });
    }

    _resetPosition() {
        this._positionGeneration++;
        this._positionFetchInFlight = false;
        this._positionMs = 0;
        this._positionTimestamp = nowMs();
    }

    _startPositionPolling() {
        if (this._positionTimeoutId)
            GLib.source_remove(this._positionTimeoutId);

        this._fetchPosition();
        this._positionTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, POSITION_POLL_INTERVAL, () => {
                this._fetchPosition();
                return GLib.SOURCE_CONTINUE;
            });
        GLib.Source.set_name_by_id(this._positionTimeoutId,
            '[dash-to-dock-plus] mpris position');
    }

    _stopPositionPolling() {
        if (this._positionTimeoutId) {
            GLib.source_remove(this._positionTimeoutId);
            this._positionTimeoutId = 0;
        }
        this._positionGeneration++;
        this._positionFetchInFlight = false;
    }

    _fetchPosition() {
        const record = this._activeRecord;
        if (!record?.proxy || this._positionFetchInFlight)
            return;

        this._positionFetchInFlight = true;
        const generation = this._positionGeneration;

        Gio.DBus.session.call(
            record.busName,
            MPRIS_PATH,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', [PLAYER_INTERFACE, 'Position']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            MPRIS_PROPERTY_TIMEOUT,
            null,
            (connection, result) => {
                if (this._destroyed || generation !== this._positionGeneration ||
                    record !== this._activeRecord)
                    return;

                this._positionFetchInFlight = false;

                try {
                    const [positionUs] = connection.call_finish(result)
                        .recursiveUnpack();
                    const position = Number(positionUs) / 1000;
                    if (!Number.isFinite(position) || position < 0)
                        return;

                    const length = record.metadata.lengthMs;
                    this._positionMs = length > 0
                        ? Math.min(position, length) : position;
                    this._positionTimestamp = nowMs();
                    this.emit('position-changed');
                } catch {
                    // Keep interpolating until the next poll succeeds.
                }
            });
    }

    _onSeeked(record, parameters) {
        if (record !== this._activeRecord)
            return;

        try {
            const [positionUs] = parameters.recursiveUnpack();
            const position = Number(positionUs) / 1000;
            if (!Number.isFinite(position) || position < 0)
                return;

            const length = record.metadata.lengthMs;
            this._positionMs = length > 0
                ? Math.min(position, length) : position;
            this._positionTimestamp = nowMs();
            this.emit('position-changed');
        } catch {
            // Ignore malformed Seeked signals.
        }
    }

    _buildArtPlan(record) {
        const metadata = record.metadata;
        const eligible = this._isVideoFrameEligible(record);
        const url = metadata.url ?? '';
        const artUrl = metadata.artUrl ?? '';
        const localUrl = localPathFromLocation(url);
        const localArt = localPathFromLocation(artUrl);
        const trackKey = metadata.trackKey;
        const busName = record.busName;

        if (!eligible) {
            const stages = artUrl
                ? [{type: 'art-url', url: artUrl}] : [];
            return {
                key: `art:${artUrl}`,
                video: false,
                trackKey,
                busName,
                stages,
            };
        }

        const localAudio = !!localUrl && isAudioFilePath(localUrl);
        const localImage = !!localUrl && isImageFilePath(localUrl);
        const localVideoPath = !localAudio && !localImage &&
            (localUrl || (isVideoFilePath(localArt) ? localArt : ''));
        const videoPlayer = this._isVideoPlayer(record);
        const browser = this._isBrowserPlayer(record);
        const allowHeavyStages = record.status !== 'Stopped';
        const stages = [];

        if (localAudio) {
            if (artUrl)
                stages.push({type: 'art-url', url: artUrl});
        } else if (allowHeavyStages) {
            if (localVideoPath)
                stages.push({type: 'video-file', path: localVideoPath});

            if (browser) {
                // Never fall back to capturing the browser window: it would
                // show the browser UI instead of the video artwork.
                if (artUrl)
                    stages.push({type: 'art-url', url: artUrl});
            } else {
                stages.push({type: 'window-capture'});
                if (artUrl)
                    stages.push({type: 'art-url', url: artUrl});
            }
        } else if (artUrl) {
            stages.push({type: 'art-url', url: artUrl});
        }

        const stageKey = stages
            .map(stage => `${stage.type}:${stage.path ?? stage.url ?? ''}`)
            .join('|');

        return {
            key: `video:${busName}:${trackKey}:${videoPlayer ? 'p' : ''}${browser ? 'b' : ''}:${stageKey}`,
            video: true,
            trackKey,
            busName,
            stages,
        };
    }

    _updateArt(active) {
        if (!active) {
            if (!this._artRequestKey && !this._artLoadingKey &&
                !this._artPixbuf && !this._artSurface)
                return;

            this._artRequestKey = '';
            this._clearArt();
            return;
        }

        const record = this._activeRecord;
        if (!record)
            return;

        const eligible = this._isVideoFrameEligible(record);
        const metadata = record.metadata;
        const cached = record.videoFrame;
        const metadataIdentity = metadataHasIdentity(metadata);
        const sameTrackCached = !!cached &&
            metadata.trackKey === cached.trackKey;

        if (eligible && cached) {
            const retainForStop = record.status === 'Stopped' &&
                (!metadataIdentity || sameTrackCached);
            const retainCurrent = sameTrackCached &&
                record.status !== 'Stopped';

            if (retainForStop || retainCurrent) {
                const cachedKey = `cached:${record.busName}:${cached.key}`;
                if (cachedKey !== this._artRequestKey) {
                    this._cancelArtLoad();
                    this._artRequestKey = cachedKey;
                }
                this._artUrl = cached.detail ?? '';
                this._artSource = cached.source ?? 'video';
                this._applyArtPixbuf(cached.pixbuf, cached.surface);
                return;
            }
        }

        // Do not cancel a slow frame extraction just because playback
        // transitioned to Stopped (which many players also clear metadata on).
        if (eligible && record.status === 'Stopped' &&
            this._artLoadingBusName === record.busName &&
            this._artLoadingKey)
            return;

        const plan = this._buildArtPlan(record);
        if (plan.key === this._artRequestKey)
            return;

        const hadArt = this._artPixbuf !== null || this._artSurface !== null;
        this._cancelArtLoad();
        const generation = this._artGeneration;
        this._artRequestKey = plan.key;
        this._artUrl = '';
        this._artSource = '';
        this._artPixbuf = null;
        this._artSurface = null;
        if (hadArt)
            this.emit('art-changed');

        if (!plan.stages.length)
            return;

        this._artLoadingKey = plan.key;
        this._artLoadingBusName = record.busName;
        this._runArtStage(record, plan, plan.stages, 0, generation);
    }

    _applyArtPixbuf(pixbuf, surface) {
        if (this._artPixbuf === pixbuf && this._artSurface === surface)
            return;

        this._artPixbuf = pixbuf;
        this._artSurface = surface;
        this.emit('art-changed');
    }

    _cancelArtLoad() {
        this._artGeneration++;
        this._artCancellable?.cancel();
        this._artCancellable = null;

        if (this._artSubprocess) {
            try {
                this._artSubprocess.force_exit();
            } catch {
                // The process may have already exited.
            }
            this._artSubprocess = null;
        }

        this._artLoadingKey = '';
        this._artLoadingBusName = '';
    }

    _clearArt() {
        this._cancelArtLoad();
        const hadArt = this._artPixbuf !== null || this._artSurface !== null;
        this._artUrl = '';
        this._artSource = '';
        this._artPixbuf = null;
        this._artSurface = null;

        if (hadArt)
            this.emit('art-changed');
    }

    _runArtStage(record, plan, stages, index, generation) {
        if (this._destroyed || generation !== this._artGeneration)
            return;

        const stage = stages[index];
        if (!stage) {
            this._artLoadingKey = '';
            this._artLoadingBusName = '';
            return;
        }

        const nextFailure = () => {
            if (this._destroyed || generation !== this._artGeneration)
                return;
            this._runArtStage(record, plan, stages, index + 1, generation);
        };

        const onSuccess = (pixbuf, surface) => {
            if (!pixbuf || !surface) {
                nextFailure();
                return;
            }
            this._artStageSucceeded(record, plan, stage, pixbuf, surface,
                generation);
        };

        switch (stage.type) {
        case 'video-file':
            this._loadVideoFileFrame(stage.path, generation, onSuccess);
            break;
        case 'art-url':
            this._loadImageFromUrl(stage.url, generation, onSuccess,
                nextFailure);
            break;
        case 'window-capture':
            this._captureWindowFrame(record, generation, onSuccess,
                nextFailure);
            break;
        default:
            nextFailure();
        }
    }

    _artStageSucceeded(record, plan, stage, pixbuf, surface, generation) {
        if (this._destroyed)
            return;

        const detail = stage.path ?? stage.url ?? '';
        const source = stage.type === 'video-file' ? 'video-file' :
            stage.type === 'window-capture' ? 'window-capture' : 'art-url';
        const metadata = record.metadata;
        const canStore = plan.video &&
            this._players.get(record.busName) === record &&
            (!metadataHasIdentity(metadata) ||
                metadata.trackKey === plan.trackKey);
        if (canStore) {
            record.videoFrame = {
                key: `${record.busName}:${plan.trackKey}:${source}:${detail}`,
                trackKey: plan.trackKey,
                pixbuf,
                surface,
                source,
                detail,
            };
        }

        if (generation !== this._artGeneration ||
            record !== this._activeRecord)
            return;

        this._artLoadingKey = '';
        this._artLoadingBusName = '';
        this._artSource = source;
        this._artUrl = detail;
        this._applyArtPixbuf(pixbuf, surface);
    }

    _loadImageFromUrl(url, generation, onSuccess, onFailure) {
        const file = fileFromLocation(url);
        if (!file) {
            onFailure();
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._artCancellable = cancellable;

        file.read_async(GLib.PRIORITY_DEFAULT, cancellable,
            (source, result) => {
                if (this._destroyed || generation !== this._artGeneration)
                    return;

                let stream;
                try {
                    stream = source.read_finish(result);
                } catch {
                    if (this._artCancellable === cancellable)
                        this._artCancellable = null;
                    onFailure();
                    return;
                }

                GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                    stream, ART_DECODE_SIZE, ART_DECODE_SIZE, true,
                    cancellable, (_stream, loadResult) => {
                        if (this._destroyed ||
                            generation !== this._artGeneration) {
                            try {
                                stream.close(null);
                            } catch {
                                // Ignore stream cleanup errors.
                            }
                            return;
                        }

                        if (this._artCancellable === cancellable)
                            this._artCancellable = null;

                        try {
                            const pixbuf =
                                GdkPixbuf.Pixbuf.new_from_stream_finish(
                                    loadResult);
                            try {
                                stream.close(null);
                            } catch {
                                // Ignore stream cleanup errors.
                            }

                            if (!pixbuf) {
                                onFailure();
                                return;
                            }

                            const surface = pixbufToCairoSurface(pixbuf);
                            if (!surface) {
                                onFailure();
                                return;
                            }

                            onSuccess(pixbuf, surface);
                        } catch {
                            try {
                                stream.close(null);
                            } catch {
                                // Ignore stream cleanup errors.
                            }
                            onFailure();
                        }
                    });
            });
    }

    _loadVideoFileFrame(path, generation, onSuccess) {
        const ffmpegThumbnailer =
            GLib.find_program_in_path('ffmpegthumbnailer');
        const ffmpeg = GLib.find_program_in_path('ffmpeg');
        if (!ffmpegThumbnailer && !ffmpeg) {
            onSuccess(null, null);
            return;
        }

        let tmpDir;
        try {
            tmpDir = GLib.dir_make_tmp('d2d-video-XXXXXX');
        } catch {
            tmpDir = null;
        }
        if (!tmpDir) {
            onSuccess(null, null);
            return;
        }

        const outPath = GLib.build_filenamev([tmpDir, 'frame.png']);
        let argv;
        if (ffmpegThumbnailer) {
            argv = [
                ffmpegThumbnailer,
                '-i', path,
                '-o', outPath,
                '-s', String(ART_DECODE_SIZE),
                '-t', '10%',
                '-q', '8',
            ];
        } else {
            argv = [
                ffmpeg,
                '-v', 'error',
                '-ss', '00:00:01',
                '-i', path,
                '-frames:v', '1',
                '-vf', `scale='min(${ART_DECODE_SIZE},iw)':'min(${ART_DECODE_SIZE},ih)':force_original_aspect_ratio=decrease`,
                '-y', outPath,
            ];
        }

        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_SILENCE |
                Gio.SubprocessFlags.STDERR_SILENCE);
        } catch {
            cleanupTempFrame(tmpDir);
            onSuccess(null, null);
            return;
        }

        this._artSubprocess = proc;
        let timedOut = false;
        let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            VIDEO_FRAME_TIMEOUT, () => {
                timeoutId = 0;
                timedOut = true;
                try {
                    proc.force_exit();
                } catch {
                    // The process may have already exited.
                }
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(timeoutId,
            '[dash-to-dock-plus] video frame extraction');

        proc.wait_async(null, (p, result) => {
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }

            let succeeded = false;
            try {
                succeeded = p.wait_finish(result);
            } catch {
                // Process was killed or failed to spawn.
            }

            if (this._artSubprocess === p)
                this._artSubprocess = null;

            let pixbuf = null;
            if (!timedOut && succeeded && !this._destroyed &&
                generation === this._artGeneration &&
                p.get_if_exited() && p.get_exit_status() === 0 &&
                GLib.file_test(outPath, GLib.FileTest.EXISTS)) {
                try {
                    pixbuf = GdkPixbuf.Pixbuf.new_from_file(outPath);
                } catch {
                    pixbuf = null;
                }
            }

            cleanupTempFrame(tmpDir);

            if (this._destroyed || generation !== this._artGeneration) {
                onSuccess(null, null);
                return;
            }
            if (!pixbuf) {
                onSuccess(null, null);
                return;
            }

            const surface = pixbufToCairoSurface(pixbuf);
            if (!surface) {
                onSuccess(null, null);
                return;
            }
            onSuccess(pixbuf, surface);
        });
    }

    _findPlayerWindow(record) {
        if (typeof global === 'undefined' ||
            typeof global.get_window_actors !== 'function')
            return null;

        const candidates = [];
        const seen = new Set();
        const addCandidate = win => {
            if (!win || seen.has(win))
                return;
            seen.add(win);
            candidates.push(win);
        };

        try {
            const app = record.appId
                ? Shell.AppSystem.get_default().lookup_app(record.appId)
                : null;
            for (const win of app?.get_windows?.() ?? [])
                addCandidate(win);
        } catch {
            // App lookup is optional.
        }

        const identifiers = new Set();
        const addIdentifier = value => {
            if (!value)
                return;
            const lower = String(value).toLowerCase();
            identifiers.add(lower);
            const stripped = lower.replace(/\.desktop$/, '');
            identifiers.add(stripped);
            if (stripped.includes('.')) {
                const tail = stripped.split('.').pop();
                if (tail && tail.length >= 2)
                    identifiers.add(tail);
            }
        };
        for (const value of [
            record.appId,
            record.desktopEntry,
            record.identity,
            record.appName,
            record.busName?.split('.').pop(),
        ])
            addIdentifier(value);

        const matches = win => {
            const values = [
                win.get_wm_class?.(),
                win.get_wm_class_instance?.(),
                win.get_gtk_application_id?.(),
                win.get_sandboxed_app_id?.(),
            ].filter(Boolean);

            for (const value of values) {
                const lower = String(value).toLowerCase();
                if (identifiers.has(lower) ||
                    identifiers.has(lower.replace(/\.desktop$/, '')))
                    return true;
            }
            return false;
        };

        try {
            for (const actor of global.get_window_actors()) {
                const win = actor.meta_window ?? actor.get_meta_window?.();
                if (win && matches(win))
                    addCandidate(win);
            }
        } catch {
            // Window enumeration may fail on some sessions.
        }

        if (!candidates.length)
            return null;

        let focusWindow = null;
        try {
            focusWindow = global.display?.focus_window ?? null;
        } catch {
            focusWindow = null;
        }

        const ordered = [];
        if (focusWindow && candidates.includes(focusWindow))
            ordered.push(focusWindow);
        for (const win of candidates) {
            if (win === focusWindow || !ordered.includes(win))
                ordered.push(win);
        }

        for (const win of ordered) {
            try {
                if (win.minimized)
                    continue;
                const actor = win.get_compositor_private?.();
                if (!actor || typeof actor.paint_to_content !== 'function' ||
                    !actor.get_texture?.())
                    continue;
                const rect = win.get_frame_rect?.();
                if (!rect || !(rect.width > 0) || !(rect.height > 0))
                    continue;
                return win;
            } catch {
                // Try the next matching window.
            }
        }

        return null;
    }

    _captureWindowFrame(record, generation, onSuccess, onFailure) {
        if (typeof Shell.Screenshot?.composite_to_stream !== 'function' ||
            typeof global === 'undefined' ||
            typeof global.get_window_actors !== 'function' ||
            typeof Mtk === 'undefined') {
            onFailure();
            return;
        }

        const window = this._findPlayerWindow(record);
        if (!window) {
            onFailure();
            return;
        }

        const actor = window.get_compositor_private?.();
        const rect = window.get_frame_rect?.();
        if (!actor || !rect || !(rect.width > 0) || !(rect.height > 0)) {
            onFailure();
            return;
        }

        let content = null;
        try {
            content = actor.paint_to_content(new Mtk.Rectangle({
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
            }));
        } catch {
            content = null;
        }

        const texture = content?.get_texture?.();
        if (!texture) {
            onFailure();
            return;
        }

        const stream = Gio.MemoryOutputStream.new_resizable();
        try {
            Shell.Screenshot.composite_to_stream(
                texture, 0, 0, rect.width, rect.height, 1, null, 0, 0, 1,
                stream, (_source, result) => {
                    if (this._destroyed ||
                        generation !== this._artGeneration)
                        return;

                    let pixbuf = null;
                    try {
                        pixbuf =
                            Shell.Screenshot.composite_to_stream_finish(result);
                    } catch {
                        pixbuf = null;
                    }
                    try {
                        stream.close(null);
                    } catch {
                        // Ignore stream cleanup errors.
                    }

                    if (!pixbuf || pixbuf.get_width() <= 0 ||
                        pixbuf.get_height() <= 0) {
                        onFailure();
                        return;
                    }

                    let scaled = pixbuf;
                    const maxDim = Math.max(pixbuf.get_width(),
                        pixbuf.get_height());
                    if (maxDim > ART_DECODE_SIZE) {
                        const scale = ART_DECODE_SIZE / maxDim;
                        try {
                            scaled = pixbuf.scale_simple(
                                Math.max(1, Math.round(pixbuf.get_width() * scale)),
                                Math.max(1, Math.round(pixbuf.get_height() * scale)),
                                GdkPixbuf.InterpType.BILINEAR) ?? pixbuf;
                        } catch {
                            scaled = pixbuf;
                        }
                    }

                    const surface = pixbufToCairoSurface(scaled);
                    if (!surface) {
                        onFailure();
                        return;
                    }
                    onSuccess(scaled, surface);
                });
        } catch {
            onFailure();
        }
    }
    destroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;

        if (this._ownerSignalId) {
            Gio.DBus.session.signal_unsubscribe(this._ownerSignalId);
            this._ownerSignalId = 0;
        }

        for (const signalId of this._ignoreSettingsSignalIds ?? [])
            this._settings?.disconnect(signalId);
        this._ignoreSettingsSignalIds = [];

        if (this._positionTimeoutId) {
            GLib.source_remove(this._positionTimeoutId);
            this._positionTimeoutId = 0;
        }

        this._cancelArtLoad();
        this._artRequestKey = '';
        this._artUrl = '';
        this._artSource = '';
        this._artPixbuf = null;
        this._artSurface = null;

        for (const record of this._players.values()) {
            if (record.propertiesSignalId && record.proxy)
                record.proxy.disconnect(record.propertiesSignalId);
            if (record.gSignalId && record.proxy)
                record.proxy.disconnect(record.gSignalId);
            record.proxy = null;
            record.videoFrame = null;
        }

        this._players.clear();
        this._order = [];
        this._activeRecord = null;
        this._lastStateKey = '';
    }
});

/**
 * The dock icon. It renders album art (or the application icon as a
 * fallback) in a circle and paints playback progress on its border.
 */
export const MediaIcon = GObject.registerClass({
    Signals: {
        'menu-state-changed': {param_types: [GObject.TYPE_BOOLEAN]},
        'sync-tooltip': {},
    },
}, class MediaIcon extends St.Button {
    _init(marker, manager, monitorIndex, position) {
        super._init({
            style_class: 'overview-tile media-player-icon',
            reactive: true,
            track_hover: true,
            can_focus: true,
            button_mask: St.ButtonMask.ONE | St.ButtonMask.TWO,
        });

        this._delegate = this;
        this.isMediaPlayerIcon = true;
        this.app = marker;
        this._manager = manager;
        this._monitorIndex = monitorIndex;
        this._position = position;
        this._iconSize = 0;
        this._menu = null;
        this._menuManager = new PopupMenu.PopupMenuManager(this);
        this._popupOpenedByHover = false;
        this._openingPopup = false;
        this._hoverShowTimeoutId = 0;
        this._hoverHideTimeoutId = 0;
        this._progressTimeoutId = 0;
        this._settings = Docking.DockManager.settings;
        this._displayStyle = 'square';

        this._iconBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'media-icon-box',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._fallbackCircle = new St.Widget({
            style_class: 'media-icon-fallback-circle',
            layout_manager: new Clutter.BinLayout(),
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._fallbackIcon = new St.Icon({
            style_class: 'media-icon-app-icon',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._fallbackCircle.add_child(this._fallbackIcon);

        this._artArea = new St.DrawingArea({
            style_class: 'media-icon-art',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._artArea.hide();
        this._artArea.connect('repaint', () => this._drawArt());

        this._progressArea = new St.DrawingArea({
            style_class: 'media-icon-progress',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._progressArea.connect('repaint', () => this._drawProgress());

        this._iconBox.add_child(this._fallbackCircle);
        this._iconBox.add_child(this._artArea);
        this._iconBox.add_child(this._progressArea);
        this.add_child(this._iconBox);

        this._iconAdapter = {
            child: this._iconBox,
            icon: this._iconBox,
            setIconSize: size => this.setIconSize(size),
        };

        this.connect('notify::hover', () => this._onHoverChanged());
        this.connect('clicked', () => this._onClicked());
        this.connect('destroy', () => this._onDestroy());

        this._manager.connectObject(
            'changed', () => this._onMediaChanged(),
            'art-changed', () => this._onArtChanged(),
            'position-changed', () => this._progressArea.queue_repaint(),
            this);
        this._settings.connectObject(
            'changed::media-player-display',
            () => this._updateDisplayStyle(),
            this);

        this._onMetaChanged();
        this._syncArt();
        this._updateAccessibleName();
        this._updateDisplayStyle();
        this.setIconSize(this._settings.dashMaxIconSize);

        this._progressTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, PROGRESS_REFRESH_INTERVAL, () => {
                if (this._manager.active && this.mapped)
                    this._progressArea.queue_repaint();
                return GLib.SOURCE_CONTINUE;
            });
        GLib.Source.set_name_by_id(this._progressTimeoutId,
            '[dash-to-dock-plus] media icon progress');
    }

    get icon() {
        return this._iconAdapter;
    }

    get iconSize() {
        return this._iconSize;
    }

    get _isRoundDisplay() {
        return this._displayStyle === 'round';
    }

    _updateDisplayStyle() {
        const style = this._settings.mediaPlayerDisplay === MediaDisplay.ROUND
            ? 'round'
            : 'square';

        this._displayStyle = style;
        for (const name of ['media-icon-square', 'media-icon-round']) {
            this._iconBox.remove_style_class_name(name);
            this._fallbackCircle.remove_style_class_name(name);
        }
        this._iconBox.add_style_class_name(`media-icon-${style}`);
        this._fallbackCircle.add_style_class_name(`media-icon-${style}`);
        this._applyFallbackShape();
        this._artArea.queue_repaint();
        this._progressArea.queue_repaint();
    }

    _applyFallbackShape() {
        if (this._iconSize <= 0)
            return;

        const {artSize} = getIconGeometry(this._iconSize, this._displayStyle);
        const fallbackSize = Math.max(1, Math.round(artSize));
        const radius = this._isRoundDisplay
            ? Math.ceil(fallbackSize / 2)
            : Math.max(1, Math.round(fallbackSize * 0.2));

        this._fallbackCircle.set_size(fallbackSize, fallbackSize);
        this._fallbackCircle.set_style(`border-radius: ${radius}px;`);
        this._fallbackIcon.icon_size =
            Math.max(8, Math.round(fallbackSize * 0.55));
    }

    setIconSize(size) {
        size = Math.max(1, Math.round(size));
        if (size === this._iconSize)
            return;

        this._iconSize = size;
        this._iconBox.set_size(size, size);
        this._artArea.set_size(size, size);
        this._progressArea.set_size(size, size);

        this._applyFallbackShape();

        this._artArea.queue_repaint();
        this._progressArea.queue_repaint();
    }

    updateIconGeometry() {
        // Media items have no associated windows to minimize into.
    }

    shouldShowTooltip() {
        // Hovering opens the media popup instead of a plain tooltip.
        return false;
    }

    activate() {
        this.popupMenu();
    }

    popupMenu() {
        if (!this._manager.active || !this.mapped)
            return false;

        this._ensureMenu();
        if (this._menu.isOpen)
            return false;

        this._popupOpenedByHover = false;
        this._openPopup();
        return false;
    }

    _onClicked() {
        if (this._openingPopup)
            return;

        if (this._menu?.isOpen) {
            this._menu.close();
            return;
        }

        this.popupMenu();
    }

    _onMediaChanged() {
        if (!this._manager.active) {
            this._cancelHoverShow();
            this._cancelHoverHide();
            if (this._menu?.isOpen)
                this._menu.close();
            return;
        }

        this._onMetaChanged();
        this._updateAccessibleName();
    }

    _onMetaChanged() {
        const active = this._manager.active;
        if (!active)
            return;

        const icon = active.appIcon ??
            Gio.ThemedIcon.new('audio-x-generic-symbolic');
        this._fallbackIcon.gicon = icon;
    }

    _onArtChanged() {
        this._syncArt();
    }

    _syncArt() {
        const hasArt = !!this._manager.artSurface;
        this._artArea.visible = hasArt;
        this._fallbackCircle.visible = !hasArt;
        if (hasArt)
            this._artArea.queue_repaint();
        this._progressArea.queue_repaint();
    }

    _updateAccessibleName() {
        const active = this._manager.active;
        if (!active)
            return;

        const title = active.title || __('Unknown title');
        const artist = active.artist ? `, ${active.artist}` : '';
        this.accessible_name = `${title}${artist}`;
    }

    _drawArt() {
        const surface = this._manager.artSurface;
        const [width, height] = this._artArea.get_surface_size();
        if (!surface || width <= 0 || height <= 0)
            return;

        const cr = this._artArea.get_context();
        const size = Math.min(width, height);
        const scale = this._iconSize > 0 ? size / this._iconSize : 1;
        const {artSize, artCornerRadius} =
            getIconGeometry(this._iconSize, this._displayStyle);
        const artSide = artSize * scale;
        const artLeft = (width - artSide) / 2;
        const artTop = (height - artSide) / 2;
        const centerX = width / 2;
        const centerY = height / 2;

        cr.save();
        if (this._isRoundDisplay)
            cr.arc(centerX, centerY, artSide / 2, 0, Math.PI * 2);
        else
            roundedRectPath(cr, artLeft, artTop, artSide, artSide,
                artCornerRadius * scale);
        cr.clip();
        cr.translate(artLeft, artTop);
        drawCover(cr, surface, artSide, artSide);
        cr.restore();
        cr.$dispose();
    }

    _drawProgress() {
        const [width, height] = this._progressArea.get_surface_size();
        const cr = this._progressArea.get_context();
        const size = Math.min(width, height);
        const active = this._manager.active;
        const length = this._manager.length;

        if (!active || size <= 0 || !(length > 0)) {
            cr.$dispose();
            return;
        }

        const scale = this._iconSize > 0 ? size / this._iconSize : 1;
        const geometry = getIconGeometry(this._iconSize, this._displayStyle);
        const {stroke, ringSize, ringRadius, ringCornerRadius} = geometry;
        const side = ringSize * scale;
        const lineWidth = Math.max(1, stroke * scale);
        const centerX = width / 2;
        const centerY = height / 2;
        const progress = clamp01(this._manager.position / length);

        cr.setLineWidth(lineWidth);
        if (cr.setLineCap)
            cr.setLineCap(1); // cairo.LINE_CAP_ROUND

        if (this._isRoundDisplay) {
            const radius = ringRadius * scale;
            cr.arc(centerX, centerY, radius, 0, Math.PI * 2);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.stroke();

            if (progress > 0) {
                cr.arc(centerX, centerY, radius, -Math.PI / 2,
                    -Math.PI / 2 + Math.PI * 2 * progress);
                cr.setSourceRGBA(1, 1, 1, 0.95);
                cr.stroke();
            }
        } else {
            const x = centerX - side / 2;
            const y = centerY - side / 2;
            const radius = ringCornerRadius * scale;

            roundedRectProgressPath(cr, x, y, side, side, radius);
            cr.setSourceRGBA(1, 1, 1, 0.22);
            cr.stroke();

            if (progress > 0) {
                roundedRectProgressPath(cr, x, y, side, side, radius);
                const perimeter = roundedRectPerimeter(side, side, radius);
                if (cr.setDash)
                    cr.setDash([perimeter * progress, perimeter], 0);
                cr.setSourceRGBA(1, 1, 1, 0.95);
                cr.stroke();
            }
        }

        cr.$dispose();
    }

    _onHoverChanged() {
        if (this.hover) {
            this._cancelHoverHide();
            this._queueHoverShow();
        } else {
            this._cancelHoverShow();
            this._scheduleHoverHide();
        }
    }

    _queueHoverShow() {
        if (this._hoverShowTimeoutId || this._menu?.isOpen ||
            !this._manager.active)
            return;

        this._hoverShowTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, HOVER_PREVIEW_SHOW_DELAY, () => {
                this._hoverShowTimeoutId = 0;
                if (!this.hover || !this.mapped || this._menu?.isOpen ||
                    !this._manager.active || this._isPointerButtonPressed())
                    return GLib.SOURCE_REMOVE;

                this._openHoverPopup();
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(this._hoverShowTimeoutId,
            '[dash-to-dock-plus] media hover show');
    }

    _cancelHoverShow() {
        if (this._hoverShowTimeoutId) {
            GLib.source_remove(this._hoverShowTimeoutId);
            this._hoverShowTimeoutId = 0;
        }
    }

    _scheduleHoverHide() {
        if (!this._popupOpenedByHover || !this._menu?.isOpen ||
            this._hoverHideTimeoutId)
            return;

        this._hoverHideTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, HOVER_PREVIEW_HIDE_DELAY, () => {
                this._hoverHideTimeoutId = 0;
                if (!this._isPointerOverHoverTargets())
                    this._menu?.close();
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(this._hoverHideTimeoutId,
            '[dash-to-dock-plus] media hover hide');
    }

    _cancelHoverHide() {
        if (this._hoverHideTimeoutId) {
            GLib.source_remove(this._hoverHideTimeoutId);
            this._hoverHideTimeoutId = 0;
        }
    }

    _isPointerButtonPressed() {
        const [, , state] = global.get_pointer();
        return (state & (Clutter.ModifierType.BUTTON1_MASK |
            Clutter.ModifierType.BUTTON2_MASK |
            Clutter.ModifierType.BUTTON3_MASK)) !== 0;
    }

    _isPointerOverActor(actor, x, y) {
        if (!actor?.mapped)
            return false;

        const [stageX, stageY] = actor.get_transformed_position();
        const [width, height] = actor.get_transformed_size();

        if (!Number.isFinite(stageX) || !Number.isFinite(stageY) ||
            !Number.isFinite(width) || !Number.isFinite(height))
            return false;

        return x >= stageX && x < stageX + width &&
            y >= stageY && y < stageY + height;
    }

    _isPointerOverHoverTargets() {
        const [x, y] = global.get_pointer();
        return this._isPointerOverActor(this, x, y) ||
            this._isPointerOverActor(this._menu?.actor, x, y);
    }

    _onPopupPointerMotion() {
        if (!this._popupOpenedByHover || !this._menu?.isOpen)
            return;

        if (this._isPointerOverHoverTargets())
            this._cancelHoverHide();
        else
            this._scheduleHoverHide();
    }

    _ensureMenu() {
        if (this._menu)
            return;

        const menu = new MediaPopupMenu(this, this._manager);
        this._menu = menu;
        this._menuManager.addMenu(menu);

        menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._cancelHoverShow();
                this.emit('menu-state-changed', true);
            } else {
                this._popupOpenedByHover = false;
                this._cancelHoverShow();
                this._cancelHoverHide();
                this._openingPopup = false;
                this.fake_release?.();
                this.emit('sync-tooltip');
                this.emit('menu-state-changed', false);
            }
        });

        menu.actor.track_hover = true;
        menu.actor.connect('notify::hover', () => {
            if (menu.actor.hover)
                this._cancelHoverHide();
            else
                this._scheduleHoverHide();
        });
        menu.actor.connect('captured-event', (_actor, event) => {
            if (event.type() === Clutter.EventType.MOTION)
                this._onPopupPointerMotion();
            return Clutter.EVENT_PROPAGATE;
        });

        const overviewId = Main.overview.connect('hiding', () => menu.close());
        menu.actor.connect('destroy', () => {
            if (this._menu === menu)
                this._menu = null;
            Main.overview.disconnect(overviewId);
            this._menuManager?.removeMenu(menu);
            this._popupOpenedByHover = false;
            this._cancelHoverHide();
        });
    }

    _openPopup() {
        this._ensureMenu();
        if (this._menu.isOpen)
            return;

        this._openingPopup = true;
        this.set_hover(true);
        this.fake_release?.();
        this._menu.popup();
        this._menuManager.ignoreRelease?.();
        this.emit('sync-tooltip');
        this._openingPopup = false;
    }

    _openHoverPopup() {
        if (!this._manager.active || !this.mapped ||
            this._isPointerButtonPressed())
            return;

        this._ensureMenu();
        if (this._menu.isOpen)
            return;

        this._popupOpenedByHover = true;
        this._openPopup();
    }

    closeMenu() {
        this._cancelHoverShow();
        this._cancelHoverHide();
        if (this._menu?.isOpen)
            this._menu.close();
    }

    _onDestroy() {
        this.closeMenu();

        if (this._progressTimeoutId) {
            GLib.source_remove(this._progressTimeoutId);
            this._progressTimeoutId = 0;
        }

        if (this._menu) {
            const menu = this._menu;
            this._menu = null;
            // The menu was closed above while its source actor was alive;
            // destroy it now that the modal grab has been released.
            menu.destroy();
        }
        this._menuManager = null;
    }
});

/**
 * Hover popup with optional album art, metadata, playback controls and a
 * seekable progress bar.
 */
export class MediaPopupMenu extends PopupMenu.PopupMenu {
    constructor(source, manager) {
        super(source, 0.5, Utils.getPosition());

        this.blockSourceEvents = true;
        this._source = source;
        this._manager = manager;
        this._dragging = false;
        this._updatingSlider = false;
        this._progressTimeoutId = 0;

        this.actor.add_style_class_name('media-popup-menu');
        Docking.DockManager.blurEffects?.add(this.box, {
            styleClass: 'dashtodockplus-blur-popup',
        });
        Main.uiGroup.add_child(this.actor);

        this._content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'media-popup-content',
            x_expand: true,
            width: POPUP_WIDTH,
        });

        this._artArea = new St.DrawingArea({
            style_class: 'media-popup-art',
            reactive: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            width: POPUP_ART_SIZE,
            height: POPUP_ART_SIZE,
        });
        this._artArea.connect('repaint', () => this._drawArt());

        this._artContainer = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            style_class: 'media-popup-art-container',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
        });
        this._artContainer.add_child(this._artArea);

        this._titleLabel = new St.Label({
            style_class: 'media-popup-title',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._titleLabel.clutter_text.set({
            ellipsize: Pango.EllipsizeMode.END,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._artistLabel = new St.Label({
            style_class: 'media-popup-artist',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._artistLabel.clutter_text.set({
            ellipsize: Pango.EllipsizeMode.END,
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._artOverlay = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'media-popup-art-overlay',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._artOverlay.add_child(new St.Widget({ y_expand: true }));
        this._artOverlay.add_child(this._titleLabel);
        this._artOverlay.add_child(this._artistLabel);
        this._artContainer.add_child(this._artOverlay);
        this._content.add_child(this._artContainer);

        this._controls = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'media-popup-controls',
            x_align: Clutter.ActorAlign.CENTER,
        });

        this._previousButton = this._makeButton(
            'media-skip-backward-symbolic', __('Previous'),
            'media-popup-previous', 18,
            () => this._manager.previous());
        this._playButton = this._makeButton(
            'media-playback-pause-symbolic', __('Pause'),
            'media-popup-play', 24,
            () => this._manager.playPause());
        this._nextButton = this._makeButton(
            'media-skip-forward-symbolic', __('Next'),
            'media-popup-next', 18,
            () => this._manager.next());

        this._controls.add_child(this._previousButton);
        this._controls.add_child(this._playButton);
        this._controls.add_child(this._nextButton);
        this._content.add_child(this._controls);

        this._progressBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'media-popup-progress',
            x_expand: true,
        });

        this._slider = new Slider.Slider(0);
        this._slider.add_style_class_name('media-popup-slider');
        this._slider.accessible_name = __('Seek');
        this._slider.connectObject(
            'drag-begin', () => this._onSliderDragBegin(),
            'drag-end', () => this._onSliderDragEnd(),
            'notify::value', () => this._onSliderValueChanged(),
            this.actor);
        this._progressBox.add_child(this._slider);

        this._timeBox = new St.BoxLayout({
            orientation: Clutter.Orientation.HORIZONTAL,
            style_class: 'media-popup-times',
            x_expand: true,
        });
        this._elapsedLabel = new St.Label({
            text: formatDuration(0),
            style_class: 'media-popup-time',
            x_expand: true,
            x_align: Clutter.ActorAlign.START,
        });
        this._durationLabel = new St.Label({
            text: formatDuration(0),
            style_class: 'media-popup-time',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
        });
        this._timeBox.add_child(this._elapsedLabel);
        this._timeBox.add_child(this._durationLabel);
        this._progressBox.add_child(this._timeBox);
        this._content.add_child(this._progressBox);

        this._section = new PopupMenu.PopupMenuSection();
        this._section.box.add_child(this._content);
        this.addMenuItem(this._section);

        this._manager.connectObject(
            'changed', () => this._syncContent(),
            'art-changed', () => this._syncArt(),
            'position-changed', () => this._updateProgress(),
            this.actor);

        this.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._syncContent();
                this._syncArt();
                this._updateProgress();
                this._artArea.queue_repaint();
                this._startProgressTimer();
            } else {
                this._stopProgressTimer();
                this._dragging = false;
            }
        });
        this.actor.connect('destroy', () => this._onDestroy());

        this._syncContent();
        this._syncArt();
        this._updateProgress();
    }

    _makeButton(iconName, accessibleName, styleClass, iconSize, callback) {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_size: iconSize,
            style_class: 'media-popup-button-icon',
            reactive: false,
        });
        const button = new St.Button({
            style_class: `media-popup-button ${styleClass}`,
            reactive: true,
            track_hover: true,
            can_focus: true,
            child: icon,
            accessible_name: accessibleName,
        });
        button.connect('clicked', () => callback());
        return button;
    }

    popup() {
        if (!this._manager.active) {
            this.close();
            return;
        }

        this._syncContent();
        this._syncArt();
        this._updateProgress();
        this.open(BoxPointer.PopupAnimation.FULL);
    }

    _syncContent() {
        const active = this._manager.active;
        if (!active) {
            if (this.isOpen)
                this.close();
            return;
        }

        this._titleLabel.text = active.title || __('Unknown title');
        this._artistLabel.text = active.artist;
        this._artistLabel.visible = !!active.artist;

        const canControl = !!active.canControl;
        const canPrevious = canControl && !!active.canGoPrevious;
        const canNext = canControl && !!active.canGoNext;
        const canPlayPause = canControl &&
            (active.status === 'Playing' ? !!active.canPause : !!active.canPlay);

        this._previousButton.reactive = canPrevious;
        this._previousButton.opacity = canPrevious ? 255 : 110;
        this._nextButton.reactive = canNext;
        this._nextButton.opacity = canNext ? 255 : 110;
        this._playButton.reactive = canPlayPause;
        this._playButton.opacity = canPlayPause ? 255 : 110;

        const isPlaying = active.status === 'Playing';
        const playIconName = isPlaying
            ? 'media-playback-pause-symbolic'
            : 'media-playback-start-symbolic';
        this._playButton.child.icon_name = playIconName;
        this._playButton.accessible_name = isPlaying
            ? __('Pause') : __('Play');

        this._updateProgress();
    }

    _syncArt() {
        const hasArt = !!this._manager.artSurface;
        const noArtClass = hasArt ? 'has-art' : 'no-art';
        const otherClass = hasArt ? 'no-art' : 'has-art';

        this._artContainer.remove_style_class_name(otherClass);
        this._artContainer.add_style_class_name(noArtClass);

        if (this._artArea.visible !== hasArt) {
            this._artArea.visible = hasArt;
            this._content.queue_relayout();
            this._section.box.queue_relayout();
            this._artContainer.queue_relayout();
            this._artContainer.get_parent()?.queue_relayout();
        }

        if (hasArt)
            this._artArea.queue_repaint();
    }

    _drawArt() {
        const surface = this._manager.artSurface;
        const [width, height] = this._artArea.get_surface_size();
        if (!surface || width <= 0 || height <= 0)
            return;

        const cr = this._artArea.get_context();
        roundedRectPath(cr, 0, 0, width, height,
            Math.min(POPUP_ART_RADIUS, width / 2, height / 2));
        cr.clip();
        drawCover(cr, surface, width, height);
        cr.$dispose();
    }

    _startProgressTimer() {
        if (this._progressTimeoutId)
            return;

        this._progressTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, PROGRESS_REFRESH_INTERVAL, () => {
                this._updateProgress();
                return GLib.SOURCE_CONTINUE;
            });
        GLib.Source.set_name_by_id(this._progressTimeoutId,
            '[dash-to-dock-plus] media popup progress');
    }

    _stopProgressTimer() {
        if (this._progressTimeoutId) {
            GLib.source_remove(this._progressTimeoutId);
            this._progressTimeoutId = 0;
        }
    }

    _onSliderDragBegin() {
        this._dragging = true;
    }

    _onSliderDragEnd() {
        if (!this._dragging)
            return;

        this._dragging = false;
        const length = this._manager.length;
        if (length > 0)
            this._manager.seekTo(clamp01(this._slider.value) * length);
    }

    _onSliderValueChanged() {
        if (this._updatingSlider || !this._manager.active)
            return;

        const length = this._manager.length;
        if (!(length > 0))
            return;

        const target = clamp01(this._slider.value) * length;
        this._elapsedLabel.text = formatDuration(target);

        if (!this._dragging)
            this._manager.seekTo(target);
    }

    _updateProgress() {
        const active = this._manager.active;
        if (!active)
            return;

        const length = this._manager.length;
        const canSeek = !!active.canControl && !!active.canSeek && length > 0;

        if (this._slider.reactive !== canSeek) {
            this._slider.reactive = canSeek;
            this._slider.opacity = canSeek ? 255 : 120;
        }

        this._durationLabel.text = formatDuration(length);

        if (this._dragging) {
            const target = clamp01(this._slider.value) * length;
            this._elapsedLabel.text = formatDuration(target);
            return;
        }

        const position = length > 0
            ? Math.min(this._manager.position, length)
            : this._manager.position;
        this._elapsedLabel.text = formatDuration(position);

        const ratio = length > 0 ? clamp01(position / length) : 0;
        if (Math.abs(this._slider.value - ratio) > 0.0001) {
            this._updatingSlider = true;
            this._slider.value = ratio;
            this._updatingSlider = false;
        }
    }

    _onDestroy() {
        this._stopProgressTimer();
    }
}
