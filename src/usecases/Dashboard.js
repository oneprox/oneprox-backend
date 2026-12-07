const sequelize = require('../models/sequelize');
const { Op } = require('sequelize');
const {
  ComplaintReportStatusIntToStr,
} = require('../models/ComplaintReport');
const { TenantStatusStrToInt } = require('../models/Tenant');
const { nonRoutineDueEndMoment, parseNonRoutineNotes } = require('../utils/nonRoutineDue');
const {
  hasInvoiceNumber,
  isPaymentPaid,
  daysUntilDue,
  needsInvoiceNumber,
  isInvoiceNumberReminderDue,
} = require('../utils/invoiceReminder');
const {
  invoiceTotal,
  amountDue,
  paidAmount,
  remainingAmount,
  isPartiallyPaid,
  isFullyPaid,
  agingDays,
} = require('../utils/paymentAmounts');

/** Invoice masuk Reminder Needed mulai H-7, berlaku sama untuk semua termin pembayaran. */
const REMINDER_NEEDED_DAYS = 7;

const FINANCIAL_PAYMENT_STATUS_ORDER = {
  overdue: 0,
  reminder_needed: 1,
  paid_partial: 2,
  scheduled: 3,
  paid: 4,
};

/**
 * Status tenant yang sudah melepas unit (lihat TenantUsecase.isTenantStatusHoldingUnits):
 * inactive(0), terminated(4), blacklisted(5). Tenant seperti ini tidak lagi menempati unit,
 * jadi tidak boleh ikut tampil di card Financial.
 */
const TENANT_STATUS_HIDDEN_FROM_FINANCIAL = [0, 4, 5];

function isTenantHiddenFromFinancial(status) {
  if (status === null || status === undefined) return false;
  const statusInt =
    typeof status === 'string' ? TenantStatusStrToInt[status.trim().toLowerCase()] : Number(status);
  if (statusInt === undefined || Number.isNaN(statusInt)) return false;
  return TENANT_STATUS_HIDDEN_FROM_FINANCIAL.includes(statusInt);
}

/**
 * Tunggakan satu invoice: nilai yang harus dibayar (Total Tagihan - PPh) dari
 * invoice ber-nomor yang sudah lewat jatuh tempo dan belum lunas — BRUTO, belum
 * dipotong pembayaran, supaya baris tenant terbaca sebagai persamaan:
 * Nilai tunggakan - Sudah dibayar = sisa yang belum masuk.
 * Invoice yang belum jatuh tempo dan yang sudah lunas menyumbang 0. Dihitung dari
 * tanggal jatuh tempo, bukan dari label status, supaya tagihan yang sudah dibayar
 * sebagian (status "Paid Partial") tetap masuk tunggakan saat sudah telat.
 */
function invoiceOutstanding(paymentData, { invoiced, pastDue }) {
  if (!invoiced || !pastDue) return 0;
  if (isFullyPaid(paymentData)) return 0;
  return amountDue(paymentData);
}

function daysLeftFromDeadline(deadline, now = new Date()) {
  const dl = deadline ? new Date(deadline) : null;
  if (!dl || Number.isNaN(dl.getTime())) return null;
  const ms = dl.getTime() - now.getTime();
  return Math.ceil(ms / (24 * 60 * 60 * 1000));
}

/**
 * Ambang Reminder Needed: H-7 untuk semua termin pembayaran.
 * @returns {'paid' | 'scheduled' | 'reminder_needed' | 'overdue'}
 */
function calculatePaymentStatus(deadline, now = new Date()) {
  if (!deadline) return 'scheduled';

  const dl = deadline ? new Date(deadline) : null;
  if (!dl || Number.isNaN(dl.getTime())) return 'scheduled';

  const left = daysLeftFromDeadline(dl, now);
  if (left === null) return 'scheduled';

  if (left < 0) return 'overdue';
  if (left <= REMINDER_NEEDED_DAYS) return 'reminder_needed';

  return 'scheduled';
}

function compareFinancialTableRows(a, b) {
  const pa = FINANCIAL_PAYMENT_STATUS_ORDER[a.status] ?? 99;
  const pb = FINANCIAL_PAYMENT_STATUS_ORDER[b.status] ?? 99;
  if (pa !== pb) return pa - pb;

  if (a.status === 'overdue' && b.status === 'overdue') {
    return (b.aging || 0) - (a.aging || 0);
  }

  const ta = a.dueDateIso ? new Date(a.dueDateIso).getTime() : Infinity;
  const tb = b.dueDateIso ? new Date(b.dueDateIso).getTime() : Infinity;
  if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
  if (Number.isNaN(ta)) return 1;
  if (Number.isNaN(tb)) return -1;
  return ta - tb;
}

class DashboardUsecase {
  constructor(
    complaintReportRepository,
    tenantRepository,
    userRepository,
    userTaskRepository,
    attendanceRepository,
    tenantUnitRepository,
    unitRepository,
    assetRepository,
    tenantPaymentLogRepository,
    tenantLegalRepository,
    settingsRepository
  ) {
    this.complaintReportRepository = complaintReportRepository;
    this.tenantRepository = tenantRepository;
    this.userRepository = userRepository;
    this.userTaskRepository = userTaskRepository;
    this.attendanceRepository = attendanceRepository;
    this.tenantUnitRepository = tenantUnitRepository;
    this.unitRepository = unitRepository;
    this.assetRepository = assetRepository;
    this.tenantPaymentLogRepository = tenantPaymentLogRepository;
    this.tenantLegalRepository = tenantLegalRepository;
    this.settingsRepository = settingsRepository;
  }

  async getDashboardStats(ctx) {
    try {
      ctx.log?.info({}, 'DashboardUsecase.getDashboardStats');

      // Get total assets count
      const allAssets = await this.assetRepository.listAll({}, ctx);
      const totalAssets = allAssets?.total ?? (allAssets?.assets?.length ?? 0);
      ctx.log?.info({ 
        totalAssets, 
        assetsCount: allAssets?.assets?.length, 
        assetsResponse: JSON.stringify(allAssets) 
      }, 'DashboardUsecase.getDashboardStats - Assets');

      // Get total units count (not deleted) - filter is_deleted is handled in repository
      const allUnits = await this.unitRepository.findAll({}, ctx);
      const totalUnits = allUnits?.total ?? (allUnits?.units?.length ?? 0);
      ctx.log?.info({ 
        totalUnits, 
        unitsCount: allUnits?.units?.length, 
        unitsResponse: JSON.stringify(allUnits) 
      }, 'DashboardUsecase.getDashboardStats - Units');

      // Get total tenants count
      const allTenants = await this.tenantRepository.findAll({}, ctx);
      const totalTenants = allTenants?.total ?? (allTenants?.tenants?.length ?? 0);
      ctx.log?.info({ 
        totalTenants, 
        tenantsCount: allTenants?.tenants?.length, 
        tenantsResponse: JSON.stringify(allTenants) 
      }, 'DashboardUsecase.getDashboardStats - Tenants');

      // Calculate total revenue from active tenants
      // Revenue = sum of rent_price from active tenants
      let totalRevenue = 0;
      if (allTenants?.tenants && allTenants.tenants.length > 0) {
        const activeTenants = allTenants.tenants.filter(tenant => {
          // Handle Sequelize model instances
          const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;
          return tenantData.status === 1; // active status
        });
        
        totalRevenue = activeTenants.reduce((sum, tenant) => {
          // Handle Sequelize model instances
          const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;
          const rentPrice = parseFloat(tenantData.rent_price) || 0;
          ctx.log?.info({ 
            tenantId: tenantData.id, 
            tenantName: tenantData.name, 
            rentPrice,
            rentPriceType: typeof tenantData.rent_price 
          }, 'DashboardUsecase.getDashboardStats - Tenant Revenue');
          return sum + rentPrice;
        }, 0);
      }
      ctx.log?.info({ totalRevenue, tenantCount: allTenants?.tenants?.length || 0 }, 'DashboardUsecase.getDashboardStats - Revenue');

      // Calculate percentage change (simplified - comparing with previous period)
      // For now, we'll use placeholder values
      const revenueChange = '+2% vs last year';
      const assetChange = '+2% vs last year';
      const unitChange = '+2% vs last year';
      const tenantChange = '-2% vs last year';

      return {
        totalRevenue: {
          value: totalRevenue,
          formatted: new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            minimumFractionDigits: 0,
            maximumFractionDigits: 0,
          }).format(totalRevenue),
          change: revenueChange,
          changeType: 'positive',
        },
        totalAssets: {
          value: totalAssets,
          formatted: totalAssets.toString(),
          change: assetChange,
          changeType: 'positive',
        },
        totalUnits: {
          value: totalUnits,
          formatted: totalUnits.toString(),
          change: unitChange,
          changeType: 'positive',
        },
        totalTenants: {
          value: totalTenants,
          formatted: totalTenants.toString(),
          change: tenantChange,
          changeType: 'negative',
        },
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getDashboardStats_error'
      );
      throw error;
    }
  }

  async getDashboardData(ctx) {
    try {
      ctx.log?.info({}, 'DashboardUsecase.getDashboardData');

      // Get recent complaints (limit 5)
      const recentComplaints = await this.complaintReportRepository.findAll(
        { limit: 5, offset: 0 },
        ctx
      );

      // Get complaint statistics for chart
      const allComplaints = await this.complaintReportRepository.findAll(
        {},
        ctx
      );

      // Calculate complaint stats
      const complaintStats = {
        total: allComplaints.total || 0,
        pending: 0,
        in_progress: 0,
        resolved: 0,
        closed: 0,
      };

      (allComplaints.complaintReports || []).forEach((cr) => {
        if (!cr) return;
        const status = ComplaintReportStatusIntToStr[cr.status] || 'pending';
        if (status === 'pending') {
          complaintStats.pending++;
        } else if (status === 'in_progress') {
          complaintStats.in_progress++;
        } else if (status === 'resolved') {
          complaintStats.resolved++;
        } else if (status === 'closed') {
          complaintStats.closed++;
        }
      });

      // Get expiring tenant contracts (contracts ending within 6 months)
      const sixMonthsFromNow = new Date();
      sixMonthsFromNow.setMonth(sixMonthsFromNow.getMonth() + 6);
      const now = new Date();

      const allTenants = await this.tenantRepository.findAll({}, ctx);
      const expiringTenants = (allTenants.tenants || [])
        .filter((tenant) => {
          if (!tenant || !tenant.contract_end_at) return false;
          try {
            const endDate = new Date(tenant.contract_end_at);
            return endDate >= now && endDate <= sixMonthsFromNow;
          } catch (error) {
            ctx.log?.warn({ tenant_id: tenant?.id, error: error.message }, 'Failed to parse contract_end_at');
            return false;
          }
        })
        .sort((a, b) => {
          try {
            return new Date(a.contract_end_at) - new Date(b.contract_end_at);
          } catch (error) {
            return 0;
          }
        })
        .slice(0, 4);

      // Get tenant units for expiring tenants
      const expiringTenantsWithUnits = await Promise.all(
        expiringTenants.map(async (tenant) => {
          try {
            const tenantUnits = await this.tenantUnitRepository.getByTenantID(
              tenant.id
            );
            const units = await Promise.all(
              tenantUnits.map(async (tu) => {
                try {
                  const unit = await this.unitRepository.findById(tu.unit_id);
                  return unit;
                } catch (error) {
                  ctx.log?.warn({ unit_id: tu.unit_id, error: error.message }, 'Failed to get unit');
                  return null;
                }
              })
            );
            return {
              ...tenant,
              units: units.filter(u => u !== null),
            };
          } catch (error) {
            ctx.log?.warn({ tenant_id: tenant.id, error: error.message }, 'Failed to get tenant units');
            return {
              ...tenant,
              units: [],
            };
          }
        })
      );

      // Get workers (users with role Kebersihan or Keamanan)
      const allUsers = await this.userRepository.listAll({}, ctx);
      const workers = (allUsers.users || []).filter(
        (user) =>
          user &&
          user.role &&
          user.role.name &&
          typeof user.role.name === 'string' &&
          (user.role.name.toLowerCase() === 'kebersihan' ||
            user.role.name.toLowerCase() === 'keamanan')
      );

      // Get worker stats (attendance and task completion)
      const workersWithStats = await Promise.all(
        workers.slice(0, 4).map(async (worker) => {
          // Calculate attendance percentage (last 30 days)
          const thirtyDaysAgo = new Date();
          thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

          // Get user tasks for this worker
          const userTasks = await this.userTaskRepository.findByUserId(
            worker.id,
            { limit: 1000, offset: 0 },
            ctx
          );

          // Calculate task completion
          // findByUserId returns an array of user tasks (main tasks with sub_user_task array)
          const allTasks = Array.isArray(userTasks) ? userTasks : [];
          // Flatten main tasks and their child tasks (sub_user_task)
          const flatTasks = allTasks.reduce((acc, mainTask) => {
            acc.push(mainTask);
            if (mainTask.sub_user_task && Array.isArray(mainTask.sub_user_task) && mainTask.sub_user_task.length > 0) {
              acc.push(...mainTask.sub_user_task);
            }
            return acc;
          }, []);
          
          const totalTasks = flatTasks.length;
          const completedTasks = flatTasks.filter(
            (ut) => {
              // Check status field (string) or completed_at field
              const status = ut.status || (ut.completed_at ? 'completed' : 'pending');
              return status === 'completed' || ut.completed_at !== null;
            }
          ).length;
          const taskCompletion =
            totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

          // For attendance, we'll use a simplified calculation
          // In a real scenario, you'd query the attendance table
          const attendance = 98; // Placeholder - should be calculated from attendance records

          return {
            id: worker.id,
            name: worker.name,
            email: worker.email,
            role: worker.role?.name || 'Unknown',
            attendance: attendance,
            taskCompletion: taskCompletion,
          };
        })
      );

      // Helper function to calculate task completion by role for a date range
      const calculateTaskCompletionByRole = (tasks, startDate, endDate) => {
        const filteredTasks = tasks.filter((ut) => {
          if (!ut.created_at) return false;
          const taskDate = new Date(ut.created_at);
          return taskDate >= startDate && taskDate < endDate;
        });

        // Categorize tasks by role (Keamanan and Kebersihan)
        const keamananTasks = filteredTasks.filter((ut) => {
          const roleName = ut.task?.role?.name || ut.user?.role?.name || '';
          return roleName.toLowerCase() === 'keamanan';
        });

        const kebersihanTasks = filteredTasks.filter((ut) => {
          const roleName = ut.task?.role?.name || ut.user?.role?.name || '';
          return roleName.toLowerCase() === 'kebersihan';
        });

        // Calculate completion for Keamanan
        const keamananTotal = keamananTasks.length;
        const keamananCompleted = keamananTasks.filter((ut) => {
          const status = ut.status || (ut.completed_at ? 'completed' : 'pending');
          return status === 'completed' || ut.completed_at !== null;
        }).length;
        const keamananCompletion = keamananTotal > 0
          ? Math.round((keamananCompleted / keamananTotal) * 100)
          : 0;

        // Calculate completion for Kebersihan
        const kebersihanTotal = kebersihanTasks.length;
        const kebersihanCompleted = kebersihanTasks.filter((ut) => {
          const status = ut.status || (ut.completed_at ? 'completed' : 'pending');
          return status === 'completed' || ut.completed_at !== null;
        }).length;
        const kebersihanCompletion = kebersihanTotal > 0
          ? Math.round((kebersihanCompleted / kebersihanTotal) * 100)
          : 0;

        return {
          keamanan: {
            completion: keamananCompletion,
            total: keamananTotal,
            completed: keamananCompleted,
          },
          kebersihan: {
            completion: kebersihanCompletion,
            total: kebersihanTotal,
            completed: kebersihanCompleted,
          },
        };
      };

      // Get all user tasks once (for last 3 months to cover weekly and monthly calculations)
      const threeMonthsAgo = new Date();
      threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
      threeMonthsAgo.setHours(0, 0, 0, 0);

      const allUserTasksResult = await this.userTaskRepository.findAll(
        {
          limit: 50000,
          offset: 0,
        },
        ctx
      );

      // Filter tasks to only include those from the last 3 months
      const allTasks = (allUserTasksResult.rows || []).filter((ut) => {
        if (!ut.created_at) return false;
        const taskDate = new Date(ut.created_at);
        return taskDate >= threeMonthsAgo;
      });

      // Get daily task completion for last 7 days, categorized by role (Keamanan and Kebersihan)
      const dailyTaskCompletion = [];
      for (let i = 6; i >= 0; i--) {
        const date = new Date();
        date.setDate(date.getDate() - i);
        date.setHours(0, 0, 0, 0);
        const nextDate = new Date(date);
        nextDate.setDate(nextDate.getDate() + 1);

        const completion = calculateTaskCompletionByRole(allTasks, date, nextDate);
        const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
        dailyTaskCompletion.push({
          day: dayNames[date.getDay()],
          date: date.toISOString().split('T')[0],
          ...completion,
        });
      }

      // Get monthly task completion for last 12 months, categorized by role
      const monthlyTaskCompletion = [];
      for (let i = 11; i >= 0; i--) {
        const monthStart = new Date();
        monthStart.setMonth(monthStart.getMonth() - i);
        monthStart.setDate(1);
        monthStart.setHours(0, 0, 0, 0);
        
        const monthEnd = new Date(monthStart);
        monthEnd.setMonth(monthEnd.getMonth() + 1);

        const completion = calculateTaskCompletionByRole(allTasks, monthStart, monthEnd);
        
        // Format month label (e.g., "Januari 2024")
        const monthLabel = monthStart.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' });
        
        monthlyTaskCompletion.push({
          month: monthLabel,
          monthStart: monthStart.toISOString().split('T')[0],
          monthEnd: new Date(monthEnd.getTime() - 1).toISOString().split('T')[0],
          ...completion,
        });
      }

      // Get units for complaints
      const complaintsWithUnits = await Promise.all(
        (recentComplaints.complaintReports || []).map(async (cr) => {
          if (!cr) {
            return null;
          }
          let unitDisplay = '-';
          if (cr.tenant_id) {
            try {
              const tenant = await this.tenantRepository.findById(cr.tenant_id, ctx);
              if (tenant) {
                const tenantUnits = await this.tenantUnitRepository.getByTenantID(tenant.id);
                if (tenantUnits && tenantUnits.length > 0) {
                  const units = await Promise.all(
                    tenantUnits.slice(0, 1).map(async (tu) => {
                      try {
                        const unit = await this.unitRepository.findById(tu.unit_id);
                        return unit;
                      } catch (error) {
                        ctx.log?.warn({ unit_id: tu.unit_id, error: error.message }, 'Failed to get unit for complaint');
                        return null;
                      }
                    })
                  );
                  const validUnits = units.filter(u => u !== null);
                  if (validUnits.length > 0) {
                    const unit = validUnits[0];
                    unitDisplay = unit.asset?.name || unit.name || '-';
                  }
                }
              }
            } catch (error) {
              ctx.log?.warn({ tenant_id: cr.tenant_id, error: error.message }, 'Failed to get tenant/unit for complaint');
            }
          }
          
          return {
            id: cr.id,
            unit: unitDisplay,
            reporter: cr.reporter?.name || cr.reporter?.email || '-',
            date: cr.created_at,
            status: ComplaintReportStatusIntToStr[cr.status] || 'pending',
          };
        })
      );

      // Filter out null complaints
      const validComplaints = complaintsWithUnits.filter(c => c !== null);

      return {
        complaints: {
          recent: validComplaints,
          stats: complaintStats,
        },
        expiringTenants: expiringTenantsWithUnits.map((tenant) => {
          if (!tenant || !tenant.contract_end_at) {
            return {
              id: tenant?.id || '',
              name: tenant?.name || '-',
              unit: '-',
              monthsRemaining: 0,
              daysRemaining: 0,
              contractEndAt: '',
            };
          }
          
          const endDate = new Date(tenant.contract_end_at);
          const now = new Date();
          const diffTime = endDate.getTime() - now.getTime();
          const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
          const diffMonths = Math.ceil(diffDays / 30);

          // Format unit name: "Unit X - Asset Name"
          let unitDisplay = '-';
          if (tenant.units && tenant.units.length > 0) {
            unitDisplay = tenant.units
              .map((u, idx) => {
                const unitName = u.name || `Unit ${idx + 1}`;
                const assetName = u.asset?.name || '';
                return assetName ? `${unitName} - ${assetName}` : unitName;
              })
              .join(', ');
          }

          return {
            id: tenant.id,
            name: tenant.name,
            unit: unitDisplay,
            monthsRemaining: diffMonths,
            daysRemaining: diffDays,
            contractEndAt: tenant.contract_end_at,
          };
        }),
        workers: workersWithStats,
        dailyTaskCompletion: dailyTaskCompletion,
        monthlyTaskCompletion: monthlyTaskCompletion,
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getDashboardData_error'
      );
      throw error;
    }
  }

  async getTopAssetRevenue(ctx) {
    try {
      ctx.log?.info({}, 'DashboardUsecase.getTopAssetRevenue');

      // Get all active tenants (status = 1 means active)
      const allTenants = await this.tenantRepository.findAll({ status: 1 }, ctx);
      
      ctx.log?.info({ 
        totalTenants: allTenants?.tenants?.length || 0,
        tenants: allTenants?.tenants?.map(t => ({ id: t.id, name: t.name, status: t.status, rent_price: t.rent_price })) || []
      }, 'DashboardUsecase.getTopAssetRevenue - Fetched Tenants');
      
      // Map to calculate revenue per asset
      const assetRevenueMap = new Map();
      const assetNameMap = new Map();
      
      if (allTenants?.tenants && allTenants.tenants.length > 0) {
        // Get all tenant units in batch
        const tenantIds = allTenants.tenants.map(t => t.id);
        const allTenantUnits = await Promise.all(
          tenantIds.map(id => this.tenantUnitRepository.getByTenantID(id))
        );

        // Get all unit IDs
        const unitIds = [];
        allTenantUnits.forEach(tenantUnits => {
          if (tenantUnits && tenantUnits.length > 0) {
            tenantUnits.forEach(tu => {
              // Handle Sequelize model instances
              const unitId = tu.unit_id || tu.get?.('unit_id') || tu.toJSON?.()?.unit_id;
              if (unitId && !unitIds.includes(unitId)) {
                unitIds.push(unitId);
              }
            });
          }
        });
      
        // Get all units in batch
        const allUnits = await Promise.all(
          unitIds.map(id => this.unitRepository.findById(id))
        );
        // Create unit map
        const unitMap = new Map();
        allUnits.forEach(unit => {
          if (unit && unit.id) {
            unitMap.set(unit.id, unit);
          }
        });

        // Get all asset IDs
        const assetIds = new Set();
        allUnits.forEach(unit => {
          if (unit && unit.asset?.id) {
            assetIds.add(unit.asset?.id);
          }
        });
        // Get all assets in batch
        const allAssets = await Promise.all(
          Array.from(assetIds).map(id => this.assetRepository.findById(id, ctx))
        );

        // Create asset name map
        allAssets.forEach(asset => {
          if (asset && asset.id) {
            assetNameMap.set(asset.id, asset.name);
          }
        });

        // Calculate revenue per asset
        allTenants.tenants.forEach((tenant, tenantIndex) => {
          // Handle Sequelize model instances
          const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;
          
          // Status should already be filtered to 1, but double-check
          if (!tenantData) {
            ctx.log?.warn({ tenantIndex }, 'DashboardUsecase.getTopAssetRevenue - Skipping invalid tenant');
            return;
          }
          
          // Always use tenant rent_price as revenue source
          const rentPrice = parseFloat(tenantData.rent_price) || 0;
          const tenantUnits = allTenantUnits[tenantIndex];
          
          ctx.log?.info({ 
            tenantId: tenantData.id,
            tenantName: tenantData.name,
            status: tenantData.status,
            rentPrice,
            tenantUnitsCount: tenantUnits?.length || 0
          }, 'DashboardUsecase.getTopAssetRevenue - Processing Tenant');
          
          // Only process if tenant has units and rent_price > 0
          if (tenantUnits && tenantUnits.length > 0 && rentPrice > 0) {
            // Distribute tenant rent_price equally among all units
            const revenuePerUnit = rentPrice / tenantUnits.length;
            
            tenantUnits.forEach(tenantUnit => {
              // Handle Sequelize model instances
              const unitId = tenantUnit.unit_id || tenantUnit.get?.('unit_id') || tenantUnit.toJSON?.()?.unit_id;
              const unit = unitMap.get(unitId);
              if (unit && unit.asset?.id) {
                const assetId = unit.asset?.id;
                const currentRevenue = assetRevenueMap.get(assetId) || 0;
                // Always use tenant rent_price divided by number of units
                assetRevenueMap.set(assetId, currentRevenue + revenuePerUnit);
                ctx.log?.info({ 
                  assetId, 
                  unitId,
                  revenuePerUnit,
                  currentRevenue,
                  newRevenue: currentRevenue + revenuePerUnit
                }, 'DashboardUsecase.getTopAssetRevenue - Adding Revenue');
              }
            });
          }
        });
      }

      // Convert map to array and sort by revenue descending
      let topAssets = [];
      if (assetRevenueMap.size > 0) {
        topAssets = Array.from(assetRevenueMap.entries())
          .map(([assetId, revenue]) => {
            const revenueValue = parseFloat(revenue) || 0;
            return {
              id: assetId,
              name: assetNameMap.get(assetId) || 'Unknown Asset',
              revenue: revenueValue,
            };
          })
          .sort((a, b) => b.revenue - a.revenue)
          .slice(0, 5)
          .map(asset => ({
            name: asset.name,
            revenue: asset.revenue,
            formatted: new Intl.NumberFormat('id-ID', {
              style: 'currency',
              currency: 'IDR',
              minimumFractionDigits: 0,
              maximumFractionDigits: 0,
            }).format(asset.revenue),
          }));
      }

      ctx.log?.info({ 
        topAssetsCount: topAssets.length,
        assetRevenueMapSize: assetRevenueMap.size,
        topAssets: topAssets.map(a => ({ name: a.name, revenue: a.revenue }))
      }, 'DashboardUsecase.getTopAssetRevenue - Result');

      // Always return an array, even if empty
      return Array.isArray(topAssets) ? topAssets : [];
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getTopAssetRevenue_error'
      );
      throw error;
    }
  }

  async getRevenueGrowth(ctx) {
    try {
      ctx.log?.info({}, 'DashboardUsecase.getRevenueGrowth');

      // Get all tenants
      const allTenants = await this.tenantRepository.findAll({}, ctx);
      
      // Initialize years from 2018 to current year + 1
      const currentYear = new Date().getFullYear();
      const startYear = 2018;
      const endYear = currentYear + 1;
      const years = [];
      for (let year = startYear; year <= endYear; year++) {
        years.push(year.toString());
      }

      // Initialize revenue map
      const revenueByYear = new Map();
      years.forEach(year => {
        revenueByYear.set(year, 0);
      });

      // Calculate revenue per year based on contract_begin_at
      if (allTenants?.tenants && allTenants.tenants.length > 0) {
        for (const tenant of allTenants.tenants) {
          if (!tenant || !tenant.contract_begin_at) continue;
          
          const contractBeginDate = new Date(tenant.contract_begin_at);
          const contractYear = contractBeginDate.getFullYear().toString();
          
          // Only count active tenants
          if (tenant.status === 1 && tenant.rent_price) {
            const currentRevenue = revenueByYear.get(contractYear) || 0;
            revenueByYear.set(contractYear, currentRevenue + (tenant.rent_price || 0));
          }
        }
      }

      // Convert to array format for chart
      const revenueData = years.map(year => revenueByYear.get(year) || 0);

      return {
        years: years,
        revenue: revenueData,
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getRevenueGrowth_error'
      );
      throw error;
    }
  }

  async getAssetOverview(queryParams, ctx) {
    try {
      ctx.log?.info({ queryParams }, 'DashboardUsecase.getAssetOverview');
      
      const { assetId } = queryParams || {};
      
      // Load all assets
      const allAssetsResponse = await this.assetRepository.listAll({ limit: 1000 }, ctx);
      const allAssets = allAssetsResponse?.assets || allAssetsResponse?.data || [];
      
      // Filter by selected asset
      let filteredAssets = allAssets;
      if (assetId && assetId !== 'all') {
        filteredAssets = allAssets.filter(a => {
          const assetData = a.toJSON ? a.toJSON() : a;
          return assetData.id === assetId;
        });
      }
      
      // Load all tenants
      const allTenantsResponse = await this.tenantRepository.findAll({ limit: 10000 }, ctx);
      const allTenants = allTenantsResponse?.tenants || allTenantsResponse?.data || [];
      
      // Filter hanya tenant yang aktif
      const activeTenantsRaw = allTenants.filter(t => {
        const tenantData = t.toJSON ? t.toJSON() : t;
        return tenantData.status === 1 || tenantData.status === 'active';
      });
      
      // Load units for each active tenant
      const activeTenantIds = activeTenantsRaw.map(t => {
        const tenantData = t.toJSON ? t.toJSON() : t;
        return tenantData.id;
      });
      
      const allTenantUnits = await Promise.all(
        activeTenantIds.map(id => this.tenantUnitRepository.getByTenantID(id))
      );
      
      // Get all unit IDs from tenant units
      const unitIds = [];
      allTenantUnits.forEach(tenantUnits => {
        if (tenantUnits && tenantUnits.length > 0) {
          tenantUnits.forEach(tu => {
            const unitId = tu.unit_id || tu.get?.('unit_id') || tu.toJSON?.()?.unit_id;
            if (unitId && !unitIds.includes(unitId)) {
              unitIds.push(unitId);
            }
          });
        }
      });
      
      // Get all units in batch
      const allUnits = await Promise.all(
        unitIds.map(id => this.unitRepository.findById(id))
      );
      
      // Create unit map for quick lookup
      const unitMap = new Map();
      allUnits.forEach(unit => {
        if (unit && unit.id) {
          unitMap.set(unit.id, unit);
        }
      });
      
      // Attach units to each active tenant
      const activeTenants = activeTenantsRaw.map((tenant, index) => {
        const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;
        const tenantUnits = allTenantUnits[index] || [];
        console.log('Tenant Units:', tenantUnits)
        const units = tenantUnits
          .map(tu => {
            const unitId = tu.unit_id || tu.get?.('unit_id') || tu.toJSON?.()?.unit_id;
            return unitMap.get(unitId);
          })
          .filter(u => u !== undefined);
        tenantData.units = units;
        return tenantData;
      });

      const filteredAssetIds = new Set(
        filteredAssets.map((a) => {
          const ad = a.toJSON ? a.toJSON() : a;
          return ad.id;
        })
      );

      const allAssetUnitsNested = await Promise.all(
        [...filteredAssetIds].map((aid) =>
          this.unitRepository.findAll(
            { asset_id: aid, limit: 20000, is_deleted: false },
            ctx
          )
        )
      );
      const allAssetUnits = [];
      allAssetUnitsNested.forEach((res) => {
        const list = res?.units ?? [];
        allAssetUnits.push(...list);
      });
      
      // Calculate overview data dari tenant aktif
      let totalLandAreaTersewa = 0;
      let totalBuildingAreaTersewa = 0;
      let totalUnits = 0;
      let totalRevenue = 0;

      filteredAssets.forEach(asset => {
        const assetData = asset.toJSON ? asset.toJSON() : asset;

        // Get units for this asset (semua unit di aset, termasuk yang belum berpenghuni)
        const assetUnits = allAssetUnits.filter((u) => {
          const aid = u.asset?.id ?? u.asset_id;
          return aid === assetData.id;
        });
        totalUnits += assetUnits.length;

        // Get active tenants for this asset (through units)
        const assetUnitIds = assetUnits.map(u => {
          const unitData = u.toJSON ? u.toJSON() : u;
          return unitData.id;
        });

        const assetTenants = activeTenants.filter(t => {
          if (!t.units || !Array.isArray(t.units)) return false;
          return t.units.some((tu) => {
            const unitId = tu.id;
            const unitAssetId = tu.asset?.id || tu.asset_id;
            return assetUnitIds.includes(unitId) || unitAssetId === assetData.id;
          });
        });

        // Calculate land area dan building area dari tenant aktif (tersewa)
        assetTenants.forEach(tenant => {
          const tenantLandArea = parseFloat(tenant.land_area) || 0;
          const tenantBuildingArea = parseFloat(tenant.building_area) || 0;
          totalLandAreaTersewa += tenantLandArea;
          totalBuildingAreaTersewa += tenantBuildingArea;
        });

        // Calculate revenue
        assetTenants.forEach(tenant => {
          const rentPrice = parseFloat(tenant.rent_price) || 0;
          totalRevenue += rentPrice;
        });
      });

      // Calculate land area dan building area dari semua unit (aset)
      let totalLandAreaAsset = 0;
      let totalBuildingAreaAsset = 0;
      allAssetUnits.forEach(unit => {
        const u = unit.toJSON ? unit.toJSON() : unit;
        totalLandAreaAsset += parseFloat(u.size) || 0;
        totalBuildingAreaAsset += parseFloat(u.building_area) || 0;
      });

      const unitsInScope = new Set();
      allAssetUnits.forEach((u) => {
        if (!u || u.id == null) return;
        const aid = u.asset?.id ?? u.asset_id;
        if (aid != null && filteredAssetIds.has(aid)) {
          unitsInScope.add(u.id);
        }
      });

      // Satu unit dihitung sekali; kategori = sektor tenant pertama yang mengisi unit
      const unitIdToCategory = new Map();
      activeTenants.forEach((tenant) => {
        const categoryName = tenant.category?.name || 'Lainnya';
        if (!tenant.units || !Array.isArray(tenant.units)) return;
        tenant.units.forEach((tu) => {
          const unitId = tu.id;
          if (!unitId || !unitsInScope.has(unitId)) return;
          if (!unitIdToCategory.has(unitId)) {
            unitIdToCategory.set(unitId, categoryName);
          }
        });
      });

      const occupiedUnits = unitIdToCategory.size;
      const occupancy = totalUnits > 0 ? (occupiedUnits / totalUnits) * 100 : 0;
      const averageRate = totalBuildingAreaTersewa > 0 ? totalRevenue / totalBuildingAreaTersewa : 0;

      const utilizationMap = new Map();
      for (const cat of unitIdToCategory.values()) {
        utilizationMap.set(cat, (utilizationMap.get(cat) || 0) + 1);
      }

      const availableUnits = Math.max(0, totalUnits - occupiedUnits);
      const utilizationSlices = Array.from(utilizationMap.entries())
        .map(([category, value]) => ({ category, value }))
        .sort((a, b) => b.value - a.value);

      if (availableUnits > 0) {
        utilizationSlices.push({ category: 'Tersedia', value: availableUnits });
      }

      const utilizationArray = utilizationSlices;

      const allFilteredTenants = filteredAssets.flatMap(asset => {
        const assetData = asset.toJSON ? asset.toJSON() : asset;
        const assetUnits = allAssetUnits.filter((u) => {
          const aid = u.asset?.id ?? u.asset_id;
          return aid === assetData.id;
        });
        const assetUnitIds = assetUnits.map(u => u.id);
        return activeTenants.filter(t => {
          if (!t.units || !Array.isArray(t.units)) return false;
          return t.units.some((tu) => {
            const unitId = tu.id;
            const unitAssetId = tu.asset?.id || tu.asset_id;
            return assetUnitIds.includes(unitId) || unitAssetId === assetData.id;
          });
        });
      });
      
      // Calculate financial performance data per triwulan (Q1, Q2, Q3, Q4)
      const currentYear = new Date().getFullYear();
      const quarters = ['Q1', 'Q2', 'Q3', 'Q4'];
      const financialMap = new Map();
      
      // Initialize semua triwulan
      quarters.forEach(quarter => {
        financialMap.set(quarter, { realisasi: 0, target: 0 });
      });
      
      // Helper function to get quarter from month
      const getQuarter = (month) => {
        if (month >= 1 && month <= 3) return 'Q1';
        if (month >= 4 && month <= 6) return 'Q2';
        if (month >= 7 && month <= 9) return 'Q3';
        if (month >= 10 && month <= 12) return 'Q4';
        return 'Q1';
      };
      
      // Get ALL payment logs for all filtered tenants
      const allTenantIds = allFilteredTenants.map(t => t.id);
      
      const allPayments = [];
      for (const tenantId of allTenantIds) {
        try {
          const payments = await this.tenantPaymentLogRepository.findByTenantId(tenantId, { limit: 1000 }, ctx);
          if (Array.isArray(payments)) {
            allPayments.push(...payments);
          } else if (payments?.rows) {
            allPayments.push(...payments.rows);
          } else if (payments?.data) {
            allPayments.push(...payments.data);
          }
        } catch (err) {
          ctx.log?.warn({ tenantId, error: err.message }, 'Error loading payments for tenant');
        }
      }
      
      // Process all payments untuk menghitung target dan realisasi
      allPayments.forEach((payment) => {
        const paymentData = payment.toJSON ? payment.toJSON() : payment;
        
        // Hitung TARGET dari billing_amount berdasarkan payment_deadline
        if (paymentData.payment_deadline && paymentData.billing_amount) {
          const deadlineDate = new Date(paymentData.payment_deadline);
          const deadlineYear = deadlineDate.getFullYear();
          
          if (deadlineYear === currentYear) {
            const month = deadlineDate.getMonth() + 1;
            const quarter = getQuarter(month);
            const billingAmount = parseFloat(paymentData.billing_amount) || 0;
            const current = financialMap.get(quarter) || { realisasi: 0, target: 0 };
            current.target += billingAmount;
            financialMap.set(quarter, current);
          }
        }
        
        // Hitung REALISASI dari paid_amount berdasarkan payment_date (hanya yang sudah dibayar)
        if (paymentData.payment_date && paymentData.paid_amount && paymentData.status === 1) {
          const paymentDate = new Date(paymentData.payment_date);
          const paymentYear = paymentDate.getFullYear();
          
          if (paymentYear === currentYear) {
            const month = paymentDate.getMonth() + 1;
            const quarter = getQuarter(month);
            const paidAmount = parseFloat(paymentData.paid_amount) || 0;
            const current = financialMap.get(quarter) || { realisasi: 0, target: 0 };
            current.realisasi += paidAmount;
            financialMap.set(quarter, current);
          }
        }
      });
      
      // Convert to array format
      const financialArray = quarters.map(quarter => {
        const data = financialMap.get(quarter) || { realisasi: 0, target: 0 };
        return { quarter, realisasi: data.realisasi, target: data.target };
      });
      
      // Load legal data: semua tenant aktif dalam scope aset, status dokumen apapun
      const legalTableData = [];
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      let legalDocSettings = [];
      if (this.settingsRepository) {
        legalDocSettings = await this.settingsRepository.findAllByValue('legal_doc', ctx);
      }
      const legalDocDescriptionByKey = new Map(
        (Array.isArray(legalDocSettings) ? legalDocSettings : []).map((setting) => [setting.key, setting.description || null])
      );

      const tenantsInLegalScope = [];
      const seenLegalTenantIds = new Set();
      allFilteredTenants.forEach((tenant) => {
        if (!seenLegalTenantIds.has(tenant.id)) {
          seenLegalTenantIds.add(tenant.id);
          tenantsInLegalScope.push(tenant);
        }
      });

      const resolveTenantAssetContext = (tenantData) => {
        const tenantUnitsForLegal = tenantData.units && Array.isArray(tenantData.units) ? tenantData.units : [];
        const tenantUnit = tenantUnitsForLegal[0];
        if (!tenantUnit) return null;

        const asset = tenantUnit?.asset || (tenantUnit?.asset_id ? filteredAssets.find((a) => {
          const assetData = a.toJSON ? a.toJSON() : a;
          return assetData.id === tenantUnit.asset_id;
        }) : null);

        if (!asset) return null;

        const assetData = asset.toJSON ? asset.toJSON() : asset;
        if (assetId && assetId !== 'all' && assetData.id !== assetId) return null;

        return { assetData, tenantUnit };
      };

      let legalPlaceholderId = -1;

      for (const tenantData of tenantsInLegalScope) {
        try {
          const context = resolveTenantAssetContext(tenantData);
          if (!context) continue;

          const { assetData, tenantUnit } = context;
          const legals = await this.tenantLegalRepository.findByTenantId(tenantData.id, ctx);
          const legalArray = Array.isArray(legals) ? legals : [];

          let addedLegalRow = false;
          legalArray.forEach((legal) => {
            const legalData = legal.toJSON ? legal.toJSON() : legal;
            const dueDate = legalData.due_date ? new Date(legalData.due_date) : null;

            legalTableData.push({
              id: legalData.id,
              tenantId: tenantData.id,
              description: legalDocDescriptionByKey.get(legalData.doc_type) || null,
              nama: tenantData.name || '-',
              aset: assetData.name || '-',
              unit: tenantUnit?.name || '-',
              jatuhTempo: dueDate
                ? dueDate.toLocaleDateString('id-ID', {
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric'
                })
                : '—',
              dueDateIso: dueDate ? dueDate.toISOString() : null,
              kewajibanMitra: legalData.keterangan || legalData.doc_type || '-',
              progress: 0,
              dokumen: legalData.keterangan || legalData.doc_type || '-',
              dokumenUrl: legalData.document_url || null,
              status: legalData.status || '',
              tipe: 'legal'
            });
            addedLegalRow = true;
          });

          if (!addedLegalRow) {
            legalTableData.push({
              id: legalPlaceholderId,
              tenantId: tenantData.id,
              description: null,
              nama: tenantData.name || '-',
              aset: assetData.name || '-',
              unit: tenantUnit?.name || '-',
              jatuhTempo: '—',
              dueDateIso: null,
              kewajibanMitra: 'Belum ada dokumen legal',
              progress: 0,
              dokumen: '—',
              dokumenUrl: null,
              status: 'tanpa_dokumen',
              tipe: 'legal'
            });
            legalPlaceholderId -= 1;
          }
        } catch (err) {
          ctx.log?.warn({ tenantId: tenantData.id, error: err.message }, 'Error loading legal for tenant');
        }
      }
      
      // Get payment logs (penagihan) yang belum dibayar
      for (const tenant of allTenants) {
        try {
          const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;
          // Ensure tenant has units loaded
          if (!tenantData.units) {
            const tenantUnits = await this.tenantUnitRepository.getByTenantID(tenantData.id);
            const tenantUnitIds = tenantUnits.map(tu => tu.unit_id || tu.get?.('unit_id') || tu.toJSON?.()?.unit_id);
            const tenantUnitsWithDetails = await Promise.all(
              tenantUnitIds.map(id => this.unitRepository.findById(id))
            );
            tenantData.units = tenantUnitsWithDetails.filter(u => u !== null);
          }
          
          const payments = await this.tenantPaymentLogRepository.findByTenantId(tenantData.id, { limit: 1000, status: 0 }, ctx);
          const paymentArray = Array.isArray(payments) ? payments : (payments?.rows || payments?.data || []);
          
          const tenantUnits = tenantData.units && Array.isArray(tenantData.units) ? tenantData.units : [];
          
          paymentArray.forEach((payment) => {
            const paymentData = payment.toJSON ? payment.toJSON() : payment;
            if (!paymentData.payment_deadline || paymentData.status !== 0) return;
            
            const deadlineDate = new Date(paymentData.payment_deadline);
            const deadlineDay = new Date(deadlineDate.getFullYear(), deadlineDate.getMonth(), deadlineDate.getDate());
            const paymentRowStatus = deadlineDay < startOfToday ? 'Overdue' : 'On Process';
            
            const tenantUnit = tenantUnits[0];
            const asset = tenantUnit?.asset || (tenantUnit?.asset_id ? filteredAssets.find(a => {
              const assetData = a.toJSON ? a.toJSON() : a;
              return assetData.id === tenantUnit.asset_id;
            }) : null);
            
            if (!asset) return;
            
            const assetData = asset.toJSON ? asset.toJSON() : asset;
            if (assetId && assetId !== 'all' && assetData.id !== assetId) return;
            
            legalTableData.push({
              id: paymentData.id,
              tenantId: tenantData.id,
              nama: tenantData.name || '-',
              aset: assetData.name || '-',
              unit: tenantUnit?.name || '-',
              jatuhTempo: deadlineDate.toLocaleDateString('id-ID', {
                day: 'numeric',
                month: 'long',
                year: 'numeric'
              }),
              dueDateIso: deadlineDate.toISOString(),
              kewajibanMitra: paymentData.billing_type || 'Pembayaran Sewa',
              progress: 0,
              dokumen: paymentData.billing_period || '-',
              dokumenUrl: null,
              status: paymentRowStatus,
              tipe: 'payment'
            });
          });
        } catch (err) {
          ctx.log?.warn({ tenantId: tenant.id, error: err.message }, 'Error loading payments for tenant');
        }
      }
      
      legalTableData.sort((a, b) => {
        const ta = a.dueDateIso ? new Date(a.dueDateIso).getTime() : 0;
        const tb = b.dueDateIso ? new Date(b.dueDateIso).getTime() : 0;
        return ta - tb;
      });
      
      return {
        overview: {
          totalLandAreaAsset,
          totalLandAreaTersewa,
          totalBuildingAreaAsset,
          totalBuildingAreaTersewa,
          occupancy,
          averageRate
        },
        utilization: utilizationArray,
        financial: financialArray,
        legal: legalTableData
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getAssetOverview_error'
      );
      throw error;
    }
  }

  /**
   * Kumpulkan semua tagihan tenant aktif beserta tenant, unit pertama, dan asetnya.
   * Dipakai bersama oleh card Financial dan reminder nomor invoice (BUG-101).
   * @returns {Promise<Array<{tenantData: object, tenantUnit: object|null, assetData: object, paymentData: object}>>}
   */
  async collectFinancialPayments(assetId, ctx) {
    const allTenantsResponse = await this.tenantRepository.findAll({ limit: 10000 }, ctx);
    const allTenants = allTenantsResponse?.tenants || allTenantsResponse?.data || [];

    // Load all assets for fallback
    const allAssetsResponse = await this.assetRepository.listAll({ limit: 1000 }, ctx);
    const allAssets = allAssetsResponse?.assets || allAssetsResponse?.data || [];

    const entries = [];

    for (const tenant of allTenants) {
      try {
        const tenantData = tenant.toJSON ? tenant.toJSON() : tenant;

        // Tenant nonaktif/terminate/blacklist sudah melepas unit → tidak muncul di card Financial
        if (isTenantHiddenFromFinancial(tenantData.status)) {
          continue;
        }

        const tenantUnits = await this.tenantUnitRepository.getByTenantID(tenantData.id);
        const tenantUnitIds = tenantUnits.map(tu => tu.unit_id || tu.get?.('unit_id') || tu.toJSON?.()?.unit_id);
        const tenantUnitsWithDetails = await Promise.all(
          tenantUnitIds.map(id => this.unitRepository.findById(id))
        );
        tenantData.units = tenantUnitsWithDetails.filter(u => u !== null);

        const tenantUnit = tenantData.units.length > 0 ? tenantData.units[0] : null;
        const asset = tenantUnit?.asset || (tenantUnit?.asset_id ? allAssets.find(a => {
          const assetData = a.toJSON ? a.toJSON() : a;
          return assetData.id === tenantUnit.asset_id;
        }) : null);

        // Skip if no asset found
        if (!asset) continue;

        const assetData = asset.toJSON ? asset.toJSON() : asset;

        // Filter by selected asset
        if (assetId && assetId !== 'all' && assetData.id !== assetId) {
          continue;
        }

        const payments = await this.tenantPaymentLogRepository.findByTenantId(tenantData.id, { limit: 1000 }, ctx);
        const paymentArray = Array.isArray(payments) ? payments : (payments?.rows || payments?.data || []);

        for (const payment of paymentArray) {
          const paymentData = payment.toJSON ? payment.toJSON() : payment;
          entries.push({ tenantData, tenantUnit, assetData, paymentData });
        }
      } catch (err) {
        ctx.log?.warn({ tenantId: tenant.id, error: err.message }, 'Error loading payments for tenant');
      }
    }

    return entries;
  }

  async getFinancialTable(queryParams, ctx) {
    try {
      ctx.log?.info({ queryParams }, 'DashboardUsecase.getFinancialTable');

      const { assetId } = queryParams || {};
      const entries = await this.collectFinancialPayments(assetId, ctx);

      const financialTableData = [];
      const now = new Date();

      for (const { tenantData, tenantUnit, assetData, paymentData } of entries) {
        // Lunas ditentukan dari jumlah bayar, bukan hanya flag status di DB:
        // data lama bisa ditandai paid padahal bayarnya kurang (=> Paid Partial).
        const isPaid = isFullyPaid(paymentData);

        const deadline = paymentData.payment_deadline ? new Date(paymentData.payment_deadline) : null;
        if (!deadline || Number.isNaN(deadline.getTime())) continue;

        // BUG-101: tagihan tanpa nomor invoice belum ditagihkan ke tenant, jadi
        // tidak boleh dihitung overdue / aging / tunggakan. Setelah lewat jatuh
        // tempo statusnya "Reminder Needed" (nomor invoice perlu diisi).
        const invoiced = hasInvoiceNumber(paymentData);
        const partiallyPaid = isPartiallyPaid(paymentData);
        const pastDue = calculatePaymentStatus(deadline, now) === 'overdue';

        // Status pembayaran menang atas status jatuh tempo: tagihan yang sudah
        // dibayar sebagian tampil "Paid Partial" walau sudah lewat jatuh tempo
        // (aturan klien: bayar tidak sesuai invoice = partial paid). Keterlambatan
        // tetap terbaca dari kolom Aging dan Nilai Tunggakan.
        let status;
        if (isPaid) {
          status = 'paid';
        } else if (partiallyPaid) {
          status = 'paid_partial';
        } else {
          status = calculatePaymentStatus(deadline, now);
          if (status === 'overdue' && !invoiced) status = 'reminder_needed';
        }

        // Aging ikut tampil untuk tagihan lunas yang telat bayar (jatuh tempo → tanggal bayar)
        const aging = agingDays(paymentData, now);

        const deskripsi = paymentData.billing_type || paymentData.billing_period || 'Tagihan Sewa';

        // BUG-104: tanpa nomor invoice tampil "-" (jangan buat nomor dari sistem)
        const invNum = invoiced ? String(paymentData.invoice_number).trim() : '-';

        let tanggalInvoiceStr = '-';
        if (paymentData.invoice_date) {
          const invD = new Date(String(paymentData.invoice_date).slice(0, 10));
          if (!Number.isNaN(invD.getTime())) {
            tanggalInvoiceStr = invD.toLocaleDateString('id-ID', {
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            });
          }
        } else if (paymentData.created_at) {
          tanggalInvoiceStr = new Date(paymentData.created_at).toLocaleDateString('id-ID', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          });
        }

        financialTableData.push({
          id: paymentData.id,
          tenantId: tenantData.id,
          nama: tenantData.name || '-',
          aset: assetData.name || '-',
          unit: tenantUnit?.name || '-',
          jatuhTempo: deadline.toLocaleDateString('id-ID', {
            day: 'numeric',
            month: 'long',
            year: 'numeric'
          }),
          dueDateIso: deadline.toISOString(),
          deskripsi: deskripsi,
          nomorInvoice: invNum,
          periodeTagihan:
            paymentData.billing_period != null && String(paymentData.billing_period).trim() !== ''
              ? String(paymentData.billing_period).trim()
              : '-',
          nomorSpk:
            paymentData.spk != null && String(paymentData.spk).trim() !== ''
              ? String(paymentData.spk).trim()
              : '-',
          catatan:
            paymentData.notes != null && String(paymentData.notes).trim() !== ''
              ? String(paymentData.notes).trim()
              : '-',
          nilaiInvoice: invoiceTotal(paymentData),
          // Sisa tagihan invoice yang sudah lewat jatuh tempo → "Nilai Tunggakan"
          outstandingAmount: invoiceOutstanding(paymentData, { invoiced, pastDue }),
          // BUG-102: nilai yang sudah dibayar & outstanding piutang (semua invoice
          // ber-nomor yang belum lunas, sudah maupun belum jatuh tempo)
          paidAmount: paidAmount(paymentData),
          receivableAmount: invoiced ? remainingAmount(paymentData) : 0,
          partiallyPaid,
          // Tagihan yang sudah tuntas; dipakai agar "Sudah dibayar" per tenant
          // hanya menghitung pembayaran atas tagihan yang masih berjalan.
          fullyPaid: isPaid,
          tanggalInvoice: tanggalInvoiceStr,
          status: status,
          aging: aging > 0 ? aging : 0,
        });
      }

      // Urutan: overdue → reminder_needed → scheduled → paid
      financialTableData.sort(compareFinancialTableRows);

      return financialTableData;
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getFinancialTable_error'
      );
      throw error;
    }
  }

  /**
   * BUG-101: daftar tagihan yang belum punya nomor invoice, satu baris per tagihan
   * (bukan per tenant), mulai 1 bulan sebelum jatuh tempo sampai nomor invoice diisi.
   * queryParams.all = 'true' menampilkan semua tanpa batas 1 bulan.
   */
  async getInvoiceNumberReminders(queryParams, ctx) {
    try {
      ctx.log?.info({ queryParams }, 'DashboardUsecase.getInvoiceNumberReminders');

      const { assetId, all } = queryParams || {};
      const showAll = String(all).toLowerCase() === 'true';
      const entries = await this.collectFinancialPayments(assetId, ctx);
      const now = new Date();

      const rows = entries
        .filter(({ paymentData }) =>
          showAll
            ? needsInvoiceNumber(paymentData)
            : isInvoiceNumberReminderDue(paymentData, now)
        )
        .map(({ tenantData, tenantUnit, assetData, paymentData }) => {
          const deadline = paymentData.payment_deadline
            ? new Date(paymentData.payment_deadline)
            : null;
          const hasDeadline = deadline !== null && !Number.isNaN(deadline.getTime());
          return {
            id: paymentData.id,
            tenantId: tenantData.id,
            nama: tenantData.name || '-',
            aset: assetData.name || '-',
            unit: tenantUnit?.name || '-',
            deskripsi: paymentData.billing_type || paymentData.billing_period || 'Tagihan Sewa',
            periodeTagihan:
              paymentData.billing_period != null && String(paymentData.billing_period).trim() !== ''
                ? String(paymentData.billing_period).trim()
                : '-',
            nilaiInvoice: invoiceTotal(paymentData),
            jatuhTempo: hasDeadline
              ? deadline.toLocaleDateString('id-ID', {
                  day: 'numeric',
                  month: 'long',
                  year: 'numeric',
                })
              : '-',
            dueDateIso: hasDeadline ? deadline.toISOString() : null,
            daysUntilDue: hasDeadline ? daysUntilDue(deadline, now) : null,
            // Sudah dibayar tapi nomor invoice belum diisi → tetap perlu dilengkapi
            isPaid: isPaymentPaid(paymentData),
          };
        });

      // Belum dibayar dulu (pekerjaan paling mendesak), lalu yang sudah dibayar.
      // Di dalam tiap kelompok: jatuh tempo terdekat di atas, tanpa jatuh tempo paling bawah.
      rows.sort((a, b) => {
        if (a.isPaid !== b.isPaid) return a.isPaid ? 1 : -1;
        const ta = a.dueDateIso ? new Date(a.dueDateIso).getTime() : Infinity;
        const tb = b.dueDateIso ? new Date(b.dueDateIso).getTime() : Infinity;
        return ta - tb;
      });
      return rows;
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getInvoiceNumberReminders_error'
      );
      throw error;
    }
  }

  /**
   * Endpoint khusus dashboard worker:
   * mengembalikan task rutin + non-rutin untuk user login.
   */
  async getWorkerUserTasks(queryParams = {}, ctx = {}) {
    try {
      const userId = ctx.userId;
      if (!userId) {
        throw new Error('Unauthorized: User ID not found');
      }

      const limit = Number.isFinite(parseInt(queryParams.limit, 10))
        ? parseInt(queryParams.limit, 10)
        : 100;
      const offset = Number.isFinite(parseInt(queryParams.offset, 10))
        ? parseInt(queryParams.offset, 10)
        : 0;

      const [routineTasks, nonRoutineResult] = await Promise.all([
        this.userTaskRepository.findByUserId(
          userId,
          { limit, offset, date_from: queryParams.date_from, date_to: queryParams.date_to },
          ctx
        ),
        this.userTaskRepository.findNonRoutineByUserId(
          userId,
          {
            limit,
            offset,
            date_from: queryParams.date_from,
            date_to: queryParams.date_to,
            period: queryParams.period,
          },
          ctx
        ),
      ]);

      const routineOnlyTasks = (Array.isArray(routineTasks) ? routineTasks : []).filter((userTask) => {
        if (!userTask) return false;
        // Keep only routine user_task and routine task definition.
        // This guards against any mixed payload from findByUserId.
        const isRoutineUserTask = userTask.is_routine !== false;
        const isRoutineTaskType = userTask.task?.is_routine !== false;
        return isRoutineUserTask && isRoutineTaskType;
      });

      return {
        routine_tasks: routineOnlyTasks,
        non_routine_tasks: Array.isArray(nonRoutineResult?.rows) ? nonRoutineResult.rows : [],
        non_routine_total: nonRoutineResult?.total || 0,
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack, queryParams },
        'DashboardUsecase.getWorkerUserTasks_error'
      );
      throw error;
    }
  }

  /**
   * Pekerjaan non rutin untuk dashboard (semua assignee), filter bulan Jakarta + opsional aset.
   */
  async getNonRoutineWork(query = {}, ctx = {}) {
    try {
      const moment = require('moment-timezone');
      const tz = process.env.TASK_DEFAULT_TIMEZONE || 'Asia/Jakarta';
      const now = moment.tz(tz);

      let date_from = query.date_from;
      let date_to = query.date_to;
      if (!date_from || !date_to) {
        const start = now.clone().startOf('month');
        const end = now.clone().endOf('month');
        date_from = start.toISOString();
        date_to = end.toISOString();
      }

      const limitParsed = parseInt(query.limit, 10);
      const offsetParsed = parseInt(query.offset, 10);
      const limit = Number.isFinite(limitParsed) ? limitParsed : 500;
      const offset = Number.isFinite(offsetParsed) ? offsetParsed : 0;

      const { rows, total } = await this.userTaskRepository.findNonRoutineDashboardRows(
        {
          asset_id: query.asset_id || null,
          date_from,
          date_to,
          limit,
          offset,
        },
        ctx
      );

      const itemsRaw = rows.map((ut) => {
        const notesObj = parseNonRoutineNotes(ut.notes);
        const areaFromNotes =
          notesObj.area != null && String(notesObj.area).trim() !== ''
            ? String(notesObj.area).trim()
            : null;
        const areaFromTask =
          ut.task?.area != null && String(ut.task.area).trim() !== ''
            ? String(ut.task.area).trim()
            : null;
        const area = areaFromNotes || areaFromTask || '-';
        const completed =
          ut.status === 'completed' || (ut.completed_at != null && ut.completed_at !== '');
        const hasStarted = ut.start_at != null && ut.start_at !== '';

        const dueEnd = nonRoutineDueEndMoment(ut.notes, tz);
        let jatuhTempo = '-';
        if (dueEnd) {
          jatuhTempo = dueEnd.clone().startOf('day').toDate().toLocaleDateString('id-ID', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          });
        } else if (ut.start_at) {
          jatuhTempo = new Date(ut.start_at).toLocaleDateString('id-ID', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
          });
        }

        let status = 'Belum Dijalankan';
        let status_tone = 'secondary';

        if (completed) {
          status = 'Selesai';
          status_tone = 'success';
        } else if (dueEnd && now.isAfter(dueEnd)) {
          status = 'Telah Jatuh Tempo';
          status_tone = 'destructive';
        } else {
          let daysLeft = null;
          if (dueEnd) {
            daysLeft = dueEnd.clone().startOf('day').diff(now.clone().startOf('day'), 'days');
          }
          const inWeek = daysLeft !== null && daysLeft >= 0 && daysLeft <= 7;
          const inTwoWeeks = daysLeft !== null && daysLeft >= 8 && daysLeft <= 14;

          if (hasStarted) {
            status = 'Dalam Proses';
            if (inWeek) status_tone = 'warning';
            else if (inTwoWeeks) status_tone = 'info';
            else status_tone = 'default';
          } else {
            status = 'Belum Dijalankan';
            if (inWeek) status_tone = 'warning';
            else if (inTwoWeeks) status_tone = 'info';
            else status_tone = 'secondary';
          }
        }

        const sortKey = (() => {
          if (status_tone === 'destructive') return 0;
          if (status_tone === 'warning') return 1;
          if (status_tone === 'info') return 2;
          if (status === 'Dalam Proses') return 3;
          if (status === 'Belum Dijalankan') return 4;
          if (status === 'Selesai') return 5;
          return 6;
        })();
        const deadlineTs = dueEnd ? dueEnd.valueOf() : ut.start_at ? new Date(ut.start_at).getTime() : Number.MAX_SAFE_INTEGER;

        return {
          id: ut.id,
          nama: ut.user?.name || '-',
          aset: ut.task?.asset?.name || '-',
          area,
          jatuhTempo,
          jenisPekerjaan: 'Non Rutin',
          deskripsiPekerjaan: ut.task?.name || '-',
          status,
          status_tone,
          sortKey,
          deadlineTs,
        };
      });

      itemsRaw.sort((a, b) => {
        if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
        return a.deadlineTs - b.deadlineTs;
      });

      const items = itemsRaw.map(({ sortKey, deadlineTs, ...row }) => row);

      const summary = {
        total: items.length,
        selesai: items.filter((i) => i.status_tone === 'success').length,
        telah_jatuh_tempo: items.filter((i) => i.status_tone === 'destructive').length,
        satu_minggu: items.filter((i) => i.status_tone === 'warning').length,
        dua_minggu: items.filter((i) => i.status_tone === 'info').length,
        dalam_proses: items.filter((i) => i.status === 'Dalam Proses').length,
        belum_dijalankan: items.filter((i) => i.status === 'Belum Dijalankan').length,
      };

      return {
        items,
        summary,
        total,
        date_from,
        date_to,
      };
    } catch (error) {
      ctx.log?.error(
        { error: error.message, stack: error.stack },
        'DashboardUsecase.getNonRoutineWork_error'
      );
      throw error;
    }
  }
}

module.exports = DashboardUsecase;

