/**
 * agora.ts — Agora RTC service layer
 *
 * Manages a single AgoraRTC client instance. All Agora interactions
 * (join, publish, subscribe, leave) go through this module.
 * Call state and UI concerns live in CallContext.tsx above this layer.
 */
import AgoraRTC, {
    IAgoraRTCClient,
    ICameraVideoTrack,
    ILocalVideoTrack,
    IMicrophoneAudioTrack,
    IRemoteVideoTrack,
    IRemoteAudioTrack,
} from 'agora-rtc-sdk-ng';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface LocalTracks {
    videoTrack: ILocalVideoTrack | null;
    audioTrack: IMicrophoneAudioTrack | null;
}

export interface RemoteUser {
    uid: string | number;
    videoTrack: IRemoteVideoTrack | null;
    audioTrack: IRemoteAudioTrack | null;
}

export type RemoteUserPublishedCallback = (user: RemoteUser) => void;
export type RemoteUserUnpublishedCallback = (uid: string | number) => void;

// ─── State ────────────────────────────────────────────────────────────────────

let client: IAgoraRTCClient | null = null;
let localVideoTrack: ILocalVideoTrack | null = null;
let localCameraTrack: ICameraVideoTrack | null = null;
let localScreenTrack: ILocalVideoTrack | null = null;
let localAudioTrack: IMicrophoneAudioTrack | null = null;
let isMuted = false;
let isCameraOff = false;
let isScreenSharing = false;
let trackCreationPromise: Promise<LocalTracks> | null = null;
const ABORT_RETRY_DELAY_MS = 150;
const ABORT_RETRY_ATTEMPTS = 1;

function normalizeAgoraError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    return String(error);
}

function isNotReadableError(error: unknown): boolean {
    if (typeof error === 'object' && error && 'name' in error) {
        const name = (error as { name?: string }).name;
        if (name === 'NotReadableError') return true;
    }

    const message = normalizeAgoraError(error).toLowerCase();
    return message.includes('notreadable') || message.includes('could not start video source');
}

function isAbortError(error: unknown): boolean {
    if (typeof error === 'object' && error && 'name' in error) {
        const name = (error as { name?: string }).name;
        if (name === 'AbortError') return true;
    }

    const message = normalizeAgoraError(error).toLowerCase();
    return message.includes('aborterror') || message.includes('aborted');
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryOnAbort<T>(
    operation: () => Promise<T>,
    label: string,
    retries = ABORT_RETRY_ATTEMPTS,
): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            return await operation();
        } catch (err) {
            lastError = err;

            if (!isAbortError(err)) {
                throw err;
            }

            const message = normalizeAgoraError(err);
            console.warn(`[Agora] ${label} request aborted${attempt < retries ? ', retrying...' : ''}:`, message);

            if (attempt < retries) {
                await delay(ABORT_RETRY_DELAY_MS);
                continue;
            }

            throw err;
        }
    }

    throw lastError ?? new Error(`${label} track request failed.`);
}

async function getVideoDeviceIds(): Promise<string[] | null> {
    try {
        const devices = await AgoraRTC.getDevices();
        return devices
            .filter((device) => device.kind === 'videoinput')
            .map((device) => device.deviceId)
            .filter(Boolean);
    } catch (err) {
        console.warn('[Agora] Unable to enumerate media devices:', normalizeAgoraError(err));
        return null;
    }
}

async function createCameraTrackWithFallback(
    videoConfig: { encoderConfig: string },
    deviceIds: string[] | null,
): Promise<ICameraVideoTrack> {
    if (!deviceIds || deviceIds.length === 0) {
        return AgoraRTC.createCameraVideoTrack(videoConfig);
    }

    let lastError: unknown;
    for (const cameraId of deviceIds) {
        try {
            return await AgoraRTC.createCameraVideoTrack({ ...videoConfig, cameraId });
        } catch (err) {
            lastError = err;
            console.warn(`[Agora] Failed to open camera ${cameraId}:`, normalizeAgoraError(err));
        }
    }

    throw lastError ?? new Error('No available camera devices.');
}

async function createLocalTracksWithFallback(): Promise<LocalTracks> {
    if (localAudioTrack || localVideoTrack) {
        return { videoTrack: localVideoTrack, audioTrack: localAudioTrack };
    }

    if (trackCreationPromise) {
        return trackCreationPromise;
    }

    trackCreationPromise = (async () => {
        const audioConfig = { ANS: true, AEC: true };
        const videoConfig = { encoderConfig: '480p_1' };
        const videoDeviceIds = await getVideoDeviceIds();
        const hasVideoDevices = videoDeviceIds === null || videoDeviceIds.length > 0;

        if (!hasVideoDevices) {
            console.info('[Agora] No camera devices detected. Starting in audio-only mode.');
        }

        if (hasVideoDevices) {
            try {
                [localAudioTrack, localVideoTrack] = await retryOnAbort(
                    () => AgoraRTC.createMicrophoneAndCameraTracks(audioConfig, videoConfig),
                    'Microphone+camera',
                );
                localCameraTrack = localVideoTrack as ICameraVideoTrack;
                return { videoTrack: localVideoTrack, audioTrack: localAudioTrack };
            } catch (err) {
                console.warn('[Agora] Failed to create mic+camera tracks:', normalizeAgoraError(err));

                if (isNotReadableError(err)) {
                    console.warn('[Agora] Camera could not be started. Falling back to audio-only.');
                }
            }
        }

        try {
            localAudioTrack = await retryOnAbort(
                () => AgoraRTC.createMicrophoneAudioTrack(audioConfig),
                'Microphone',
            );
            localVideoTrack = null;
            localCameraTrack = null;
            return { videoTrack: null, audioTrack: localAudioTrack };
        } catch (err) {
            console.warn('[Agora] Failed to create microphone track:', normalizeAgoraError(err));
        }

        if (hasVideoDevices) {
            try {
                localVideoTrack = await retryOnAbort(
                    () => createCameraTrackWithFallback(videoConfig, videoDeviceIds),
                    'Camera',
                );
                localCameraTrack = localVideoTrack as ICameraVideoTrack;
                localAudioTrack = null;
                return { videoTrack: localVideoTrack, audioTrack: null };
            } catch (err) {
                console.warn('[Agora] Failed to create camera track:', normalizeAgoraError(err));
            }
        }

        throw new Error('Unable to access microphone or camera. Please check device permissions and close other apps using the camera.');
    })();

    try {
        return await trackCreationPromise;
    } finally {
        trackCreationPromise = null;
    }
}

// ─── Client initialisation ────────────────────────────────────────────────────

function getClient(): IAgoraRTCClient {
    if (!client) {
        client = AgoraRTC.createClient({ mode: 'rtc', codec: 'vp8' });
    }
    return client;
}

// ─── Event registration ───────────────────────────────────────────────────────

/**
 * Subscribe to remote user publishing events.
 * Call this BEFORE joining a channel so you don't miss the first publish.
 */
export function onRemoteUserPublished(callback: RemoteUserPublishedCallback) {
    const c = getClient();

    c.on('user-published', async (agoraUser, mediaType) => {
        await c.subscribe(agoraUser, mediaType);

        const remoteUser: RemoteUser = {
            uid: agoraUser.uid,
            videoTrack: mediaType === 'video' ? (agoraUser.videoTrack ?? null) : null,
            audioTrack: mediaType === 'audio' ? (agoraUser.audioTrack ?? null) : null,
        };

        // Auto-play audio immediately
        if (mediaType === 'audio' && agoraUser.audioTrack) {
            agoraUser.audioTrack.play();
        }

        callback(remoteUser);
    });
}

/**
 * Subscribe to remote user un-publishing / leaving events.
 */
export function onRemoteUserUnpublished(callback: RemoteUserUnpublishedCallback) {
    const c = getClient();

    c.on('user-unpublished', (agoraUser) => {
        callback(agoraUser.uid);
    });

    c.on('user-left', (agoraUser) => {
        callback(agoraUser.uid);
    });
}

// ─── Core call functions ──────────────────────────────────────────────────────

/**
 * Join an Agora channel, create and publish local audio+video tracks.
 * @param appId    - Agora App ID (from env, safe to expose)
 * @param channel  - Agora channel name (e.g. "call_studentId_teacherId")
 * @param token    - Short-lived token fetched from our secure backend
 * @param uid      - Numeric UID for this user in the Agora channel
 * @returns        - Local video and audio tracks
 */
export async function joinCall(
    appId: string,
    channel: string,
    token: string,
    uid: number,
): Promise<LocalTracks> {
    const c = getClient();

    // Join channel
    await c.join(appId, channel, token, uid);

    const tracks = await createLocalTracksWithFallback();

    const tracksToPublish = [tracks.audioTrack, tracks.videoTrack].filter(Boolean) as (IMicrophoneAudioTrack | ILocalVideoTrack)[];
    if (tracksToPublish.length === 0) {
        throw new Error('No local media tracks available to publish.');
    }

    await c.publish(tracksToPublish);

    isMuted = !tracks.audioTrack;
    isCameraOff = !tracks.videoTrack;

    return { videoTrack: tracks.videoTrack, audioTrack: tracks.audioTrack };
}

/**
 * Leave the channel, unpublish, and release all local media tracks.
 */
export async function leaveCall(): Promise<void> {
    try {
        if (localAudioTrack) {
            localAudioTrack.stop();
            localAudioTrack.close();
            localAudioTrack = null;
        }

        if (localScreenTrack) {
            localScreenTrack.stop();
            localScreenTrack.close();
            localScreenTrack = null;
        }

        if (localCameraTrack) {
            localCameraTrack.stop();
            localCameraTrack.close();
            localCameraTrack = null;
        }

        localVideoTrack = null;

        if (client) {
            await client.leave();
        }
    } catch (err) {
        console.error('[Agora] Error leaving call:', err);
    }

    isMuted = false;
    isCameraOff = false;
    isScreenSharing = false;
}

/**
 * Toggle microphone mute state.
 * @returns new muted state (true = muted)
 */
export async function toggleMute(): Promise<boolean> {
    if (!localAudioTrack) return isMuted;

    isMuted = !isMuted;
    await localAudioTrack.setMuted(isMuted);
    return isMuted;
}

/**
 * Toggle camera on/off.
 * @returns new camera-off state (true = camera disabled)
 */
export async function toggleCamera(): Promise<boolean> {
    if (!localCameraTrack) return isCameraOff;

    isCameraOff = !isCameraOff;
    await localCameraTrack.setMuted(isCameraOff);
    return isCameraOff;
}

/** Start screen sharing (publishes a screen video track). */
export async function startScreenShare(
    onEnded?: (restoredTrack: ILocalVideoTrack | null) => void,
): Promise<ILocalVideoTrack> {
    const c = getClient();

    if (isScreenSharing && localScreenTrack) {
        return localScreenTrack;
    }

    const screenConfig = {
        encoderConfig: '1080p_1',
        optimizationMode: 'detail' as const,
    };

    const screenTrackResult = await retryOnAbort(
        () => AgoraRTC.createScreenVideoTrack(screenConfig, false as any),
        'Screen',
    );

    const screenVideoTrack = Array.isArray(screenTrackResult)
        ? screenTrackResult[0]
        : screenTrackResult;

    if (localVideoTrack) {
        try {
            await c.unpublish(localVideoTrack);
        } catch (err) {
            console.warn('[Agora] Failed to unpublish current video track:', normalizeAgoraError(err));
        }
    }

    localScreenTrack = screenVideoTrack;
    localVideoTrack = screenVideoTrack;
    isScreenSharing = true;

    screenVideoTrack.on('track-ended', async () => {
        try {
            const restoredTrack = await stopScreenShare();
            onEnded?.(restoredTrack);
        } catch (err) {
            console.warn('[Agora] Screen share ended with error:', normalizeAgoraError(err));
        }
    });

    await c.publish(screenVideoTrack);

    return screenVideoTrack;
}

/** Stop screen sharing and restore camera video if available. */
export async function stopScreenShare(): Promise<ILocalVideoTrack | null> {
    const c = getClient();

    if (!isScreenSharing) {
        return localVideoTrack;
    }

    if (localScreenTrack) {
        try {
            await c.unpublish(localScreenTrack);
        } catch (err) {
            console.warn('[Agora] Failed to unpublish screen track:', normalizeAgoraError(err));
        }
        localScreenTrack.stop();
        localScreenTrack.close();
        localScreenTrack = null;
    }

    isScreenSharing = false;

    if (localCameraTrack) {
        try {
            await c.publish(localCameraTrack);
            if (isCameraOff) {
                await localCameraTrack.setMuted(true);
            }
        } catch (err) {
            console.warn('[Agora] Failed to republish camera track:', normalizeAgoraError(err));
        }
        localVideoTrack = localCameraTrack;
        return localCameraTrack;
    }

    localVideoTrack = null;
    return null;
}

/** Returns current screen share state */
export function getScreenShareState(): boolean {
    return isScreenSharing;
}

/** Returns current mute state */
export function getMuteState(): boolean {
    return isMuted;
}

/** Returns current camera state */
export function getCameraState(): boolean {
    return isCameraOff;
}
