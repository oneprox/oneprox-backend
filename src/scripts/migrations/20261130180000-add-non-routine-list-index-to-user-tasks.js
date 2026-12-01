'use strict';

/**
 * Daftar pekerjaan non-rutin di dashboard menyaring `is_routine = false`
 * sekaligus rentang `created_at`. Index komposit ini membuat filter bulan
 * tidak perlu memindai seluruh tabel.
 *
 * Di Postgres index dibuat CONCURRENTLY supaya penulisan tetap jalan.
 */
const INDEX = {
  name: 'user_tasks_is_routine_created_at_idx',
  fields: ['is_routine', 'created_at'],
};

module.exports = {
  up: async (queryInterface) => {
    const concurrently = queryInterface.sequelize.getDialect() === 'postgres';
    await queryInterface.addIndex('user_tasks', INDEX.fields, {
      name: INDEX.name,
      concurrently,
    });
  },

  down: async (queryInterface) => {
    const concurrently = queryInterface.sequelize.getDialect() === 'postgres';
    await queryInterface.removeIndex('user_tasks', INDEX.name, { concurrently });
  },
};
