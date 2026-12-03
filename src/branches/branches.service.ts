import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { TablePickerView } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { isEmptyPatch } from '../common/patch';
import { BRANCH_LIMITS } from './branch-limits';
import { CreateBranchDto, UpdateBranchDto } from './dto/branch.dto';

@Injectable()
export class BranchesService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly billing?: BillingService,
  ) {}

  async list(organizationId: string | null, userId: string | null = null) {
    if (!organizationId) {
      return [];
    }

    // Un miembro asignado a una sucursal sólo ve la suya; el resto ve todas.
    const membership = userId
      ? await this.prisma.membership.findUnique({
          where: {
            userId_organizationId: { userId, organizationId },
          },
          select: { branchId: true },
        })
      : null;

    const branches = await this.prisma.branch.findMany({
      where: {
        organizationId,
        ...(membership?.branchId ? { id: membership.branchId } : {}),
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      include: {
        _count: {
          select: { memberships: { where: { isActive: true } } },
        },
      },
    });

    return branches.map((branch) => ({
      id: branch.id,
      name: branch.name,
      address: branch.address,
      phone: branch.phone,
      isActive: branch.isActive,
      defaultTipPercent: branch.defaultTipPercent,
      tablePickerView: branch.tablePickerView,
      userCount: branch._count.memberships,
      createdAt: branch.createdAt,
    }));
  }

  async create(organizationId: string | null, dto: CreateBranchDto) {
    const orgId = this.requireOrganization(organizationId);
    const name = dto.name.trim();

    const existing = await this.prisma.branch.findUnique({
      where: { organizationId_name: { organizationId: orgId, name } },
    });

    if (existing) {
      throw new ConflictException('Ya existe una sucursal con ese nombre');
    }

    await this.assertWithinLimit(orgId);

    const branch = await this.prisma.$transaction(async (tx) => {
      const created = await tx.branch.create({
        data: {
          organizationId: orgId,
          name,
          address: dto.address?.trim() || null,
          phone: dto.phone?.trim() || null,
          defaultTipPercent: dto.defaultTipPercent ?? 0,
        },
      });

      // La primera sucursal no significa "tengo varias": el flag se activa
      // recién con la segunda. La intención del onboarding y la realidad de la
      // base quedan alineadas.
      const branchCount = await tx.branch.count({
        where: { organizationId: orgId },
      });

      await tx.organization.update({
        where: { id: orgId },
        data: { hasBranches: branchCount > 1 },
      });

      return created;
    });

    await this.refreshBilling(orgId);

    return this.serialize(branch);
  }

  async update(
    organizationId: string | null,
    id: string,
    dto: UpdateBranchDto,
  ) {
    const orgId = this.requireOrganization(organizationId);
    const branch = await this.getBranch(orgId, id);

    const data: {
      name?: string;
      address?: string | null;
      phone?: string | null;
      isActive?: boolean;
      defaultTipPercent?: number;
      tablePickerView?: TablePickerView;
    } = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();

      if (name !== branch.name) {
        const existing = await this.prisma.branch.findUnique({
          where: { organizationId_name: { organizationId: orgId, name } },
        });

        if (existing && existing.id !== branch.id) {
          throw new ConflictException('Ya existe una sucursal con ese nombre');
        }

        data.name = name;
      }
    }

    if (dto.address !== undefined) {
      const address = dto.address.trim() || null;
      if (address !== branch.address) data.address = address;
    }

    if (dto.phone !== undefined) {
      const phone = dto.phone.trim() || null;
      if (phone !== branch.phone) data.phone = phone;
    }

    if (dto.isActive !== undefined && dto.isActive !== branch.isActive) {
      if (dto.isActive && !branch.isActive) {
        await this.assertWithinLimit(orgId, branch.id);
      }

      if (!dto.isActive && branch.isActive) {
        await this.assertCanDeactivate(orgId, branch);
      }

      data.isActive = dto.isActive;
    }

    if (
      dto.defaultTipPercent !== undefined &&
      dto.defaultTipPercent !== branch.defaultTipPercent
    ) {
      data.defaultTipPercent = dto.defaultTipPercent;
    }

    if (
      dto.tablePickerView !== undefined &&
      dto.tablePickerView !== branch.tablePickerView
    ) {
      data.tablePickerView = dto.tablePickerView;
    }

    if (isEmptyPatch(data)) {
      return this.serialize(branch);
    }

    const updated = await this.prisma.branch.update({
      where: { id: branch.id },
      data,
    });

    await this.refreshBilling(orgId);

    return this.serialize(updated);
  }

  /** Las sucursales no se borran: se desactivan para conservar su historial. */
  async deactivate(organizationId: string | null, id: string) {
    const orgId = this.requireOrganization(organizationId);
    const branch = await this.getBranch(orgId, id);

    await this.assertCanDeactivate(orgId, branch);

    const updated = await this.prisma.branch.update({
      where: { id: branch.id },
      data: { isActive: false },
    });

    await this.refreshBilling(orgId);

    return this.serialize(updated);
  }

  /** Ajusta el cobro por sucursal sin tumbar la operación si MP falla. */
  private async refreshBilling(organizationId: string): Promise<void> {
    if (!this.billing) return;

    try {
      await this.billing.refreshQuantity(organizationId);
    } catch {
      // El siguiente cobro se reconcilia desde Facturación.
    }
  }

  private requireOrganization(organizationId: string | null): string {
    if (!organizationId) {
      throw new NotFoundException('Organización no encontrada');
    }
    return organizationId;
  }

  private async getBranch(organizationId: string, id: string) {
    const branch = await this.prisma.branch.findFirst({
      where: { id, organizationId },
    });

    if (!branch) {
      throw new NotFoundException('Sucursal no encontrada');
    }

    return branch;
  }

  private async assertCanDeactivate(
    organizationId: string,
    branch: { id: string; isActive: boolean },
  ) {
    if (!branch.isActive) return;

    const activeOthers = await this.prisma.branch.count({
      where: {
        organizationId,
        isActive: true,
        id: { not: branch.id },
      },
    });

    if (activeOthers === 0) {
      throw new BadRequestException(
        'Debe quedar al menos una sucursal activa. Activa otra antes de desactivar esta.',
      );
    }
  }

  private async assertWithinLimit(organizationId: string, exceptId?: string) {
    if (!this.prisma.organizationSubscription) {
      return;
    }

    const [active, subscription] = await Promise.all([
      this.prisma.branch.count({
        where: {
          organizationId,
          isActive: true,
          ...(exceptId ? { id: { not: exceptId } } : {}),
        },
      }),
      this.prisma.organizationSubscription.findUnique({
        where: { organizationId },
        include: { plan: true },
      }),
    ]);

    const max =
      subscription?.plan.maxBranches ?? BRANCH_LIMITS.maxActiveBranches;

    if (max !== null && active >= max) {
      throw new BadRequestException(
        `Tu plan permite hasta ${max} sucursal(es) activa(s). Desactiva una o cambia de plan para crear otra.`,
      );
    }
  }

  private serialize(branch: {
    id: string;
    name: string;
    address: string | null;
    phone: string | null;
    isActive: boolean;
    defaultTipPercent: number;
    tablePickerView: TablePickerView;
    createdAt: Date;
  }) {
    return {
      id: branch.id,
      name: branch.name,
      address: branch.address,
      phone: branch.phone,
      isActive: branch.isActive,
      defaultTipPercent: branch.defaultTipPercent,
      tablePickerView: branch.tablePickerView,
      createdAt: branch.createdAt,
    };
  }
}
