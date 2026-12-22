// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

import {Shell} from './dependencies/gi.js';

const DEFAULT_BLUR_RADIUS = 24;

/**
 * Manage background blur effects attached to dock actors.
 *
 * Shell.BlurEffect with the BACKGROUND mode blurs whatever is painted below an
 * actor without blurring the actor itself. That is exactly what a translucent
 * dock, menu or preview needs, and it is the same native blur primitive used by
 * GNOME Shell on GNOME 51 and newer.
 */
export class BlurEffectManager {
    constructor(settings) {
        this._settings = settings;
        this._entries = new Map();
        this._enabled = false;
        this._supported = BlurEffectManager.isSupported();

        this._settingsId = settings.connect('changed::blur-effect',
            () => this._syncAll());
        this._syncAll();
    }

    static isSupported() {
        return typeof Shell.BlurEffect === 'function' &&
            Shell.BlurMode?.BACKGROUND !== undefined;
    }

    get supported() {
        return this._supported;
    }

    get enabled() {
        return this._enabled;
    }

    /**
     * Attach a background blur effect to @actor.
     *
     * @param {Clutter.Actor} actor actor to blur behind
     * @param {object} [params] optional radius and style class
     * @returns {object|null} the tracked entry, if any
     */
    add(actor, {radius = DEFAULT_BLUR_RADIUS, styleClass = null} = {}) {
        if (!actor)
            return null;

        let entry = this._entries.get(actor);
        if (!entry) {
            entry = {
                radius,
                styleClass,
                effect: null,
                destroyId: 0,
            };
            this._entries.set(actor, entry);
            entry.destroyId = actor.connect('destroy', () => {
                entry.destroyId = 0;
                this._entries.delete(actor);
            });
        } else {
            entry.radius = radius;
            entry.styleClass = styleClass;
        }

        this._syncEntry(actor, entry);
        return entry;
    }

    remove(actor) {
        const entry = this._entries.get(actor);
        if (!entry)
            return;

        if (entry.destroyId) {
            try {
                actor.disconnect(entry.destroyId);
            } catch {
                // The actor may already be disposing.
            }
            entry.destroyId = 0;
        }

        this._removeEffect(actor, entry);
        this._removeStyleClass(actor, entry);
        this._entries.delete(actor);
    }

    _syncAll() {
        const enabled = this._supported &&
            this._settings.get_boolean('blur-effect');

        if (enabled === this._enabled)
            return;

        this._enabled = enabled;
        for (const [actor, entry] of this._entries)
            this._syncEntry(actor, entry);
    }

    _syncEntry(actor, entry) {
        if (!this._enabled) {
            this._removeEffect(actor, entry);
            this._removeStyleClass(actor, entry);
            return;
        }

        if (!entry.effect) {
            entry.effect = new Shell.BlurEffect({
                mode: Shell.BlurMode.BACKGROUND,
                radius: entry.radius,
                brightness: 1.0,
            });
            actor.add_effect(entry.effect);
        } else {
            entry.effect.radius = entry.radius;
        }

        if (entry.styleClass)
            actor.add_style_class_name(entry.styleClass);
    }

    _removeEffect(actor, entry) {
        if (!entry.effect)
            return;

        try {
            actor.remove_effect(entry.effect);
        } catch {
            // The actor may already be disposing.
        }
        entry.effect = null;
    }

    _removeStyleClass(actor, entry) {
        if (!entry.styleClass)
            return;

        try {
            actor.remove_style_class_name(entry.styleClass);
        } catch {
            // The actor may already be disposing.
        }
    }

    destroy() {
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }

        for (const [actor, entry] of this._entries) {
            if (entry.destroyId) {
                try {
                    actor.disconnect(entry.destroyId);
                } catch {
                    // The actor may already be disposing.
                }
                entry.destroyId = 0;
            }
            this._removeEffect(actor, entry);
            this._removeStyleClass(actor, entry);
        }

        this._entries.clear();
        this._settings = null;
    }
}
