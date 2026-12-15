import { EventEmitter } from 'node:events';
import { Subject } from 'rxjs';

import {
  openSseStream,
  serializeSseMessage,
  writeSseHeaders,
} from './sse';

function createResponseMock() {
  const res = new EventEmitter() as EventEmitter & {
    status: jest.Mock;
    setHeader: jest.Mock;
    flushHeaders: jest.Mock;
    write: jest.Mock;
    end: jest.Mock;
    writableEnded: boolean;
    destroyed: boolean;
  };

  res.status = jest.fn();
  res.setHeader = jest.fn();
  res.flushHeaders = jest.fn();
  res.write = jest.fn().mockReturnValue(true);
  res.end = jest.fn();
  res.writableEnded = false;
  res.destroyed = false;

  return res;
}

function createRequestMock() {
  return Object.assign(new EventEmitter(), {
    socket: {
      setNoDelay: jest.fn(),
      setTimeout: jest.fn(),
    },
  });
}

describe('SSE', () => {
  it('serializa datos JSON y mensajes con event/comment/multilínea', () => {
    expect(serializeSseMessage({ data: { type: 'ping' } })).toBe(
      'data: {"type":"ping"}\n\n',
    );
    expect(
      serializeSseMessage({
        type: 'delta',
        id: 3,
        comment: 'nota\nsegunda',
        data: 'hola\nmundo',
      }),
    ).toBe(
      'event: delta\nid: 3\n: nota\n: segunda\ndata: hola\ndata: mundo\n\n',
    );
    expect(serializeSseMessage('texto')).toBe('data: texto\n\n');
  });

  it('no envía la cabecera hop-by-hop Connection', () => {
    const res = createResponseMock();

    writeSseHeaders(res as never);

    const headers = res.setHeader.mock.calls.map(([key]) =>
      String(key).toLowerCase(),
    );
    expect(headers).not.toContain('connection');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Content-Type',
      'text/event-stream; charset=utf-8',
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'no-cache, no-transform',
    );
    expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
    expect(res.flushHeaders).toHaveBeenCalledTimes(1);
  });

  it('abre el stream, reenvía eventos y libera la suscripción al cerrar', () => {
    jest.useFakeTimers();
    const req = createRequestMock();
    const res = createResponseMock();
    const source = new Subject<unknown>();

    openSseStream(req as never, res as never, source, {
      heartbeatMs: 20_000,
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.write).toHaveBeenCalledWith(': connected\n\n');

    res.write.mockClear();
    source.next({ data: { type: 'ROUND_UPDATED', orderId: 'order-1' } });
    expect(res.write).toHaveBeenCalledWith(
      'data: {"type":"ROUND_UPDATED","orderId":"order-1"}\n\n',
    );

    res.write.mockClear();
    jest.advanceTimersByTime(20_000);
    expect(res.write).toHaveBeenCalledWith(': ping\n\n');

    res.emit('close');
    expect(source.observed).toBe(false);
    res.write.mockClear();
    jest.advanceTimersByTime(40_000);
    expect(res.write).not.toHaveBeenCalled();

    jest.useRealTimers();
  });

  it('cierra la respuesta cuando el observable termina', () => {
    const req = createRequestMock();
    const res = createResponseMock();
    const source = new Subject<unknown>();

    openSseStream(req as never, res as never, source, { heartbeatMs: 0 });
    source.complete();

    expect(res.end).toHaveBeenCalledTimes(1);
  });
});
