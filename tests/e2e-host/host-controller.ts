import { Body, Controller, Get, Inject, Post, Req, Res, UseFilters } from '@nestjs/common';
import { TenantError } from '@ts-foundation/tenant-core';
import { TenantApiExceptionFilter } from '@ts-foundation/tenant-nestjs';
import type { E2EIdentityRuntime, E2ERequestIdentity } from './identity-cookie.js';
import { E2E_SESSION_COOKIE } from './identity-cookie.js';

export const E2E_IDENTITY_RUNTIME = Symbol('E2E_IDENTITY_RUNTIME');

export function createE2EHostController() {
  class E2EHostController {
    constructor(private readonly identity: E2EIdentityRuntime) {}

    async session(request: E2ERequestIdentity) {
      return { session: await this.identity.session(request) };
    }

    async signIn(_request: E2ERequestIdentity, response: { setHeader(name: string, value: string): void }, body?: { profile?: unknown }) {
      if (body?.profile !== undefined && typeof body.profile !== 'string') {
        throw new TenantError('INVALID_INPUT');
      }
      const issued = await this.identity.signIn(body?.profile);
      response.setHeader('Set-Cookie', serializeSessionCookie(issued.cookieValue));
      return { currentTenantId: issued.currentTenantId };
    }

    async signOut(request: E2ERequestIdentity, response: { setHeader(name: string, value: string): void }) {
      await this.identity.signOut(request);
      response.setHeader('Set-Cookie', `${E2E_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      return { signedOut: true };
    }

    async selectTenant(request: E2ERequestIdentity, body: { tenantId?: unknown }) {
      if (typeof body?.tenantId !== 'string') throw new TenantError('INVALID_INPUT');
      await this.identity.selectTenant(request, body.tenantId);
      return { selected: true };
    }

    async selectSecretRef(request: E2ERequestIdentity, body: { purpose?: unknown }) {
      if (body?.purpose !== 'CONFIG' && body?.purpose !== 'DATA_SOURCE' && body?.purpose !== 'THIRD_PARTY_MAPPING') {
        throw new TenantError('INVALID_INPUT');
      }
      return { secretRef: await this.identity.selectSecretRef(request, body.purpose) };
    }
  }

  const prototype = E2EHostController.prototype;
  Controller('_e2e')(E2EHostController);
  UseFilters(TenantApiExceptionFilter)(E2EHostController);
  bindMethod(prototype, 'session', Get('session'), [Req()]);
  bindMethod(prototype, 'signIn', Post('sign-in'), [Req(), Res({ passthrough: true }), Body()]);
  bindMethod(prototype, 'signOut', Post('sign-out'), [Req(), Res({ passthrough: true })]);
  bindMethod(prototype, 'selectTenant', Post('select-tenant'), [Req(), Body()]);
  bindMethod(prototype, 'selectSecretRef', Post('select-secret-ref'), [Req(), Body()]);
  Inject(E2E_IDENTITY_RUNTIME)(E2EHostController, undefined, 0);
  return E2EHostController;
}

function bindMethod(target: object, name: string, route: MethodDecorator, parameters: ParameterDecorator[]): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (!descriptor) throw new Error(`E2E_HOST_METHOD_MISSING:${name}`);
  route(target, name, descriptor);
  parameters.forEach((parameter, index) => parameter(target, name, index));
}

function serializeSessionCookie(value: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('E2E_SESSION_COOKIE_INVALID');
  return `${E2E_SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax`;
}
