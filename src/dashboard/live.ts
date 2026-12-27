// Shared live-view classification and HTTP streaming helpers for window video (fMP4)
// and screencast frames (multipart MJPEG).

import type { ServerResponse } from 'node:http';
import { isTakeoverBrowser, isWindowBrowser } from '../browser/display.ts';
import { isPrivateProviderSession, type Session } from '../sessions/manager.ts';
import type { Screencast, Stream } from './screencast.ts';

export type SessionView = 'vnc' | 'window' | 'screencast' | 'none';
export type ClientSessionView = 'window' | 'screencast' | 'none';
export type WindowCloseReason = 'session_closed' | 'client_closed' | 'sign_out' | 'expired' | 'failed' | 'revoked' | 'shutdown';

export const MJPEG_BOUNDARY = 'browserctl-frame';
const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

export interface LiveStreamHandle {
  browser: string;
  owner: string;
  close: (reason: WindowCloseReason, clean?: boolean) => void;
}

export function sessionView(session: Session): SessionView {
  if (session.purpose === 'sign_in') return 'vnc';
  if (isWindowBrowser(session.browser)) return 'window';
  if (session.registration && !isPrivateProviderSession(session)) return 'screencast';
  return 'none';
}

export function clientSessionView(session: Session): ClientSessionView {
  const view = sessionView(session);
  return view === 'window' || view === 'screencast' ? view : 'none';
}

export function canTakeoverSession(session: Session): boolean {
  return session.purpose === 'agent' && isTakeoverBrowser(session.browser);
}

export interface StreamWindowOptions {
  owner: string;
  expiresAt?: number;
  headers?: Record<string, string>;
  streams: Set<LiveStreamHandle>;
  onClose?: (reason: WindowCloseReason) => void;
  onError?: () => void;
}

/** Stream a window-backed session as fragmented H.264 MP4 until the client disconnects or the session ends. */
export function streamWindowVideo(session: Session, response: ServerResponse, options: StreamWindowOptions): boolean {
  if (session.state !== 'ready' || !isWindowBrowser(session.browser)) return false;
  const capture = session.browser.captureWindow();
  let closeReason: WindowCloseReason | undefined;
  let closing = false;
  let destroyTimer: NodeJS.Timeout | undefined;
  const close = (reason: WindowCloseReason, clean = false) => {
    closeReason ??= reason;
    if (closing) return;
    closing = true;
    capture.stream.unpipe(response);
    capture.stop();
    if (response.destroyed) return;
    if (clean && !response.writableEnded) {
      response.end();
      destroyTimer = setTimeout(() => {
        if (!response.destroyed) response.destroy();
      }, 1_000).unref();
      return;
    }
    response.destroy();
  };
  const handle: LiveStreamHandle = { browser: session.id, owner: options.owner, close };
  options.streams.add(handle);
  const onSessionClosing = async () => {
    close('session_closed', true);
  };
  session.closers.push(onSessionClosing);
  const expiry = options.expiresAt !== undefined
    ? setTimeout(() => close('expired'), Math.max(0, options.expiresAt - Date.now())).unref()
    : undefined;
  response.once('close', () => {
    options.streams.delete(handle);
    const index = session.closers.indexOf(onSessionClosing);
    if (index >= 0) session.closers.splice(index, 1);
    if (expiry) clearTimeout(expiry);
    clearTimeout(destroyTimer);
    capture.stream.unpipe(response);
    capture.stop();
    options.onClose?.(closeReason ?? 'client_closed');
  });
  const ended = () => {
    if (closing || response.destroyed) return;
    if (session.state === 'ready') {
      options.onError?.();
      close('failed');
    } else {
      close('session_closed', true);
    }
  };
  capture.onError(ended);
  capture.stream.once('error', ended);
  capture.stream.once('end', ended);
  response.writeHead(200, {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    ...options.headers,
    'content-type': 'video/mp4',
    'cross-origin-resource-policy': 'same-origin',
  });
  response.flushHeaders();
  capture.stream.pipe(response, { end: false });
  return true;
}

export interface StreamScreencastOptions {
  browser: string;
  owner: string;
  stream: Extract<Stream, 'focused' | 'grid'>;
  streams: Set<LiveStreamHandle>;
  onClose?: (reason: WindowCloseReason) => void;
}

/** Stream a session's screencast as multipart MJPEG JPEG frames until the client disconnects or the session ends. */
export function streamScreencastMjpeg(screencast: Screencast, response: ServerResponse, options: StreamScreencastOptions): boolean {
  if (screencast.closed) return false;
  let closeReason: WindowCloseReason | undefined;
  let closing = false;
  let destroyTimer: NodeJS.Timeout | undefined;
  let unwatch: (() => void) | undefined;
  let offClose: (() => void) | undefined;
  const close = (reason: WindowCloseReason, clean = false) => {
    closeReason ??= reason;
    if (closing) return;
    closing = true;
    unwatch?.();
    unwatch = undefined;
    offClose?.();
    offClose = undefined;
    if (response.destroyed) return;
    if (clean && !response.writableEnded) {
      response.end();
      destroyTimer = setTimeout(() => {
        if (!response.destroyed) response.destroy();
      }, 1_000).unref();
      return;
    }
    response.destroy();
  };
  const handle: LiveStreamHandle = { browser: options.browser, owner: options.owner, close };
  options.streams.add(handle);
  response.once('close', () => {
    options.streams.delete(handle);
    clearTimeout(destroyTimer);
    unwatch?.();
    unwatch = undefined;
    offClose?.();
    offClose = undefined;
    options.onClose?.(closeReason ?? 'client_closed');
  });
  response.writeHead(200, {
    'content-type': `multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cross-origin-resource-policy': 'same-origin',
  });
  response.flushHeaders();
  offClose = screencast.onClose(() => close('session_closed', true));
  if (closing) return true;
  unwatch = screencast.watch({
    stream: options.stream,
    send(frame) {
      if (closing || response.destroyed || response.writableEnded || response.writableLength > MAX_BUFFERED_BYTES) return false;
      const header = Buffer.from(
        `--${MJPEG_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.jpeg.length}\r\n\r\n`,
        'ascii',
      );
      response.write(header);
      response.write(frame.jpeg);
      response.write('\r\n');
      return true;
    },
  });
  return true;
}
