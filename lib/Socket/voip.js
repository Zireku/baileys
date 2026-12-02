import { Boom } from '@hapi/boom';
/** ActiveCall controls, exposed on the socket as callPlay, callEnqueue, callSkip, ... */
const ACTIVE_CALL_METHODS = [
    'mute',
    'waitForEnd',
    'play',
    'enqueue',
    'skip',
    'queued',
    'nowPlaying',
    'playVideo',
    'enqueueVideo',
    'skipVideo',
    'queuedVideo',
    'nowPlayingVideo',
    'isVideo',
    'startScreenShare',
    'stopScreenShare',
    'isScreenShare'
];
/**
 * Puts the VoIP client on the socket, so calls need no separate import.
 * The WASM engine only loads on the first call: a socket that never calls pays nothing.
 */
export const makeVoipSocket = (sock, voipConfig = {}) => {
    let client;
    let voip;
    const incomingGroupCalls = new Map();
    const INCOMING_CALL_TTL_MS = 15 * 60 * 1000;

    // Passively track incoming group call offers so joinGroupCall(groupJid) works out of the box without loading WASM early.
    if (sock?.ws?.on) {
        sock.ws.on('CB:call', node => {
            try {
                const child = Array.isArray(node?.content) ? node.content[0] : null;
                if (!child) return;
                const callId = String(child.attrs?.['call-id'] || child.attrs?.call_id || '').trim();
                const groupJid = String(child.attrs?.['group-jid'] || child.attrs?.group_jid || '').trim();
                const callCreatorJid = String(child.attrs?.['call-creator'] || node.attrs?.from || '').trim();
                if (child.tag === 'offer' && callId && groupJid && groupJid.endsWith('@g.us')) {
                    const children = Array.isArray(child.content) ? child.content : [];
                    const isVideo = children.some(c => c?.tag === 'video');
                    const groupInfo = children.find(c => c?.tag === 'group_info');
                    const lidUserJids = [];
                    const pnUserJids = [];
                    const deviceJidsCsv = [];
                    if (groupInfo && Array.isArray(groupInfo.content)) {
                        for (const u of groupInfo.content) {
                            if (u?.tag !== 'user' || !u?.attrs?.jid) continue;
                            const uJid = String(u.attrs.jid);
                            const devs = Array.isArray(u.content)
                                ? u.content.filter(d => d?.tag === 'device' && d?.attrs?.jid).map(d => String(d.attrs.jid))
                                : [uJid];
                            lidUserJids.push(uJid);
                            pnUserJids.push(uJid.endsWith('@s.whatsapp.net') ? uJid : '');
                            deviceJidsCsv.push((devs.length ? devs : [uJid]).join(','));
                        }
                    }
                    incomingGroupCalls.set(groupJid, {
                        callId,
                        groupJid,
                        callCreatorJid,
                        initialPeerJid: String(node.attrs?.from || callCreatorJid),
                        isVideo,
                        pnUserJids,
                        lidUserJids,
                        deviceJidsCsv,
                        timestamp: Date.now()
                    });
                } else if ((child.tag === 'terminate' || child.tag === 'reject') && callId) {
                    for (const [gJid, info] of incomingGroupCalls.entries()) {
                        if (info.callId === callId) incomingGroupCalls.delete(gJid);
                    }
                }
            } catch {}
        });
    }

    const getIncomingGroupCall = groupJid => {
        const key = String(groupJid || '').trim();
        if (!key) return null;
        const entry = incomingGroupCalls.get(key);
        if (!entry) return null;
        if (Date.now() - entry.timestamp > INCOMING_CALL_TTL_MS) {
            incomingGroupCalls.delete(key);
            return null;
        }
        return entry;
    };

    const getVoipClient = () => {
        client ??= import('../Voip/index.js')
            .then(({ makeVoipClient }) => makeVoipClient(sock, voipConfig))
            .then(started => (voip = started))
            .catch(error => {
                client = undefined;
                throw error;
            });
        return client;
    };
    // the engine keeps one call at a time, so "the call" is always this one
    const getActiveCall = () => voip?._activeCall ?? null;
    const requireActiveCall = () => {
        const call = getActiveCall();
        if (!call) {
            throw new Boom('no active call; start one with callUser, callGroup or joinGroupCall', { statusCode: 404 });
        }
        return call;
    };
    // a reconnect builds a new socket, and the old engine must not outlive this one
    sock.ev.on('connection.update', ({ connection }) => {
        if (connection === 'close' && client) {
            const closing = client;
            client = undefined;
            voip = undefined;
            closing.then(engine => engine.disconnect()).catch(() => { });
        }
    });
    const controls = Object.fromEntries(ACTIVE_CALL_METHODS.map(name => [
        `call${name[0].toUpperCase()}${name.slice(1)}`,
        (...args) => requireActiveCall()[name](...args)
    ]));
    return Object.assign(sock, {
        ...controls,
        getVoipClient,
        getActiveCall,
        getIncomingGroupCall,
        // VoipClient.call wants a phone number, so drop the server and device parts of a jid
        callUser: async (jid, options) => (await getVoipClient()).call(String(jid).split('@')[0].split(':')[0], options),
        callGroup: async (groupJid, options) => (await getVoipClient()).callGroup(groupJid, options),
        joinGroupCall: async (invite, options) => (await getVoipClient()).joinGroupCall(invite, options),
        acceptCall: async (isMicEnabled = true) => (await getVoipClient()).acceptCall(isMicEnabled),
        endCall: () => getActiveCall()?.end(),
        resetCallState: () => voip?.resetCallState()
    });
};
//# sourceMappingURL=voip.js.map
