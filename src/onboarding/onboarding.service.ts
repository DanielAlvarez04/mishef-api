import { Injectable } from '@nestjs/common';
import { CategoryKind } from '@prisma/client';

import type { JwtUser } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';

export interface OnboardingChecklistStatus {
  /** Categorías de artículos propias, activas y no pertenecientes al core. */
  hasCategories: boolean;
  /** Artículos activos y no archivados. */
  hasArticles: boolean;
  /** El negocio ya tiene a alguien más además del dueño. */
  hasTeam: boolean;
  /** Alta del negocio, para limitar el checklist a cuentas nuevas. */
  organizationCreatedAt: string | null;
}

@Injectable()
export class OnboardingService {
  constructor(private readonly prisma: PrismaService) {}

  async getChecklist(user: JwtUser): Promise<OnboardingChecklistStatus> {
    const organizationId = user.organizationId;

    if (!organizationId) {
      return {
        hasCategories: false,
        hasArticles: false,
        hasTeam: false,
        organizationCreatedAt: null,
      };
    }

    const [categories, articles, teamMembers, invitations, organization] =
      await Promise.all([
        this.prisma.category.count({
          where: {
            organizationId,
            kind: CategoryKind.ARTICLE,
            isActive: true,
            isCore: false,
          },
        }),
        this.prisma.item.count({
          where: {
            organizationId,
            isActive: true,
            isArchived: false,
          },
        }),
        this.prisma.membership.count({
          where: {
            organizationId,
            isActive: true,
          },
        }),
        // Invitar ya cuenta como equipo: el dueño no tiene que esperar a que
        // la persona acepte para ver el paso completado.
        this.prisma.invitation.count({
          where: {
            organizationId,
            acceptedAt: null,
            expiresAt: { gt: new Date() },
          },
        }),
        this.prisma.organization.findUnique({
          where: { id: organizationId },
          select: { createdAt: true },
        }),
      ]);

    return {
      hasCategories: categories > 0,
      hasArticles: articles > 0,
      hasTeam: teamMembers > 1 || invitations > 0,
      organizationCreatedAt: organization?.createdAt.toISOString() ?? null,
    };
  }
}
