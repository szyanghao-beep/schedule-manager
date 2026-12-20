/*
 * store.js — 渲染进程内存数据仓库：状态 + 变更订阅 + 防抖持久化。
 * 所有业务数据变更统一走这里的 CRUD 方法，保证「变更 -> 通知订阅者 -> 防抖保存」链路一致。
 *
 * 同步化改造（v1.2.2）：
 *   - 每条记录带 updatedAt / deleted（软删除墓碑），删除不再物理移除，保证多端同步不丢删除信息。
 *   - get() 返回「存活视图」（过滤 deleted），渲染层行为不变；
 *   - getRaw() 返回完整数据（含墓碑），供同步客户端使用。
 */
window.Store = (function () {
  'use strict';

  const state = {
    categories: [],
    events: [],
    todos: [],
    settings: { defaultRemindBefore: 15, urgentThresholdHours: 24, theme: 'system' },
    accounts: [],
    transactions: [],
    bookkeepingCategories: [],
    budgets: [],
    memorials: [],
    customers: [],  // 2.3.2 客户商机（含 amountHistory 金额流水 / stageHistory 阶段留痕）
    followups: [],  // 2.3.2 跟进记录
  };

  const listeners = [];
  let saveTimer = null;

  function alive(list) {
    return list.filter(function (x) { return !x.deleted; });
  }

  // 存活视图（渲染层使用）
  function get() {
    return {
      categories: alive(state.categories),
      events: alive(state.events),
      todos: alive(state.todos),
      settings: state.settings,
      accounts: alive(state.accounts),
      transactions: alive(state.transactions),
      bookkeepingCategories: alive(state.bookkeepingCategories),
      budgets: alive(state.budgets),
      memorials: alive(state.memorials),
      customers: alive(state.customers),
      followups: alive(state.followups),
    };
  }

  // 完整数据（含软删除墓碑，供同步使用）
  function getRaw() { return state; }

  function subscribe(fn) {
    listeners.push(fn);
    return function () {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function emit() {
    listeners.forEach(function (fn) {
      try { fn(state); } catch (e) { console.error(e); }
    });
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      // ⚠️ 这里必须包含**所有**需要落盘的顶层数组。
      // 曾漏了 customers / followups：客户的新增与修改只留在渲染层内存里，
      // 既不落盘也不参与同步推送；而一旦点同步，主进程会用它自己那份（没有客户的）
      // 数据合并后写盘并刷新界面 —— 用户看到的就是「多端同步之后客户被清空」。
      // test/field-coverage.test.js 会强制这里与 publicData / data:save / applyImported
      // 的字段集合保持一致。
      window.API.saveData({
        categories: state.categories,
        events: state.events,
        todos: state.todos,
        settings: state.settings,
        accounts: state.accounts,
        transactions: state.transactions,
        bookkeepingCategories: state.bookkeepingCategories,
        budgets: state.budgets,
        memorials: state.memorials,
        customers: state.customers,
        followups: state.followups,
      });
    }, 500);
  }

  // 提交：通知订阅者并防抖持久化
  function commit() { emit(); scheduleSave(); }

  function set(partial) {
    if (partial && partial.settings && typeof partial.settings === 'object') {
      // settings 深合并：防止只传部分字段时整体覆盖丢配置
      partial = Object.assign({}, partial, { settings: Object.assign({}, state.settings, partial.settings) });
    }
    Object.assign(state, partial);
    commit();
  }

  function touch(rec) {
    const now = Date.now();
    // 兜底补 id：缺 id 的记录在同步合并时会挤到同一个 key（entityType:undefined）上，
    // 合并后只剩一条 —— 表现为「一批数据被清空」。放在这个统一入口，
    // 任何实体、任何调用路径都不会漏。
    // 注意用赋值而不是 Object.assign 默认值：调用方显式传 id: undefined 时，
    // Object.assign 会把默认值覆盖掉，仍然得到 undefined。
    if (!rec.id) rec.id = window.Utils.genId();
    // updatedAt 取「当前时间」与「记录已有时间 + 1」的较大者，保证同一条记录时间戳单调递增，
    // 避免本地时钟回拨时新编辑被服务端 LWW 误判为「旧编辑」而拒绝。
    rec.updatedAt = Math.max(now, (rec.updatedAt || 0) + 1);
    rec.localModifiedAt = now;  // 本地修改追踪（推送增量提取用，客户端墙钟时间轴）
  }

  // ---- 分类 ----
  function addCategory(cat) {
    touch(cat);
    state.categories.push(cat);
    commit();
  }

  function updateCategory(id, patch) {
    const c = state.categories.find(function (x) { return x.id === id && !x.deleted; });
    if (!c) return;
    Object.assign(c, patch);
    touch(c);
    // 同步冗余字段到关联条目，保证列表渲染一致
    state.events.forEach(function (e) { if (e.categoryId === id && !e.deleted) { e.categoryName = c.name; e.categoryColor = c.color; touch(e); } });
    state.todos.forEach(function (t) { if (t.categoryId === id && !t.deleted) { t.categoryName = c.name; t.categoryColor = c.color; touch(t); } });
    commit();
  }

  function deleteCategory(id) {
    const c = state.categories.find(function (x) { return x.id === id && !x.deleted; });
    if (c) { c.deleted = true; touch(c); }
    // 兜底：关联条目归为「未分类」
    const fallback = { categoryId: '', categoryName: '未分类', categoryColor: '#8a8f98' };
    state.events.forEach(function (e) { if (e.categoryId === id && !e.deleted) { Object.assign(e, fallback); touch(e); } });
    state.todos.forEach(function (t) { if (t.categoryId === id && !t.deleted) { Object.assign(t, fallback); touch(t); } });
    commit();
  }

  // ---- 日程 ----
  function addEvent(ev) {
    touch(ev);
    state.events.push(ev);
    commit();
  }
  function updateEvent(id, patch) {
    const e = state.events.find(function (x) { return x.id === id && !x.deleted; });
    if (e) { Object.assign(e, patch); touch(e); commit(); }
  }
  function deleteEvent(id) {
    const e = state.events.find(function (x) { return x.id === id && !x.deleted; });
    if (e) { e.deleted = true; touch(e); commit(); }
  }

  // ---- 待办 ----
  function addTodo(t) {
    touch(t);
    state.todos.push(t);
    commit();
  }
  function updateTodo(id, patch) {
    const t = state.todos.find(function (x) { return x.id === id && !x.deleted; });
    if (t) { Object.assign(t, patch); touch(t); commit(); }
  }
  function deleteTodo(id) {
    const t = state.todos.find(function (x) { return x.id === id && !x.deleted; });
    if (t) { t.deleted = true; touch(t); commit(); }
  }
  function deleteTodos(ids) {
    const set = {};
    ids.forEach(function (i) { set[i] = true; });
    state.todos.forEach(function (x) { if (set[x.id] && !x.deleted) { x.deleted = true; touch(x); } });
    commit();
  }
  function updateTodos(ids, patch) {
    const set = {};
    ids.forEach(function (i) { set[i] = true; });
    state.todos.forEach(function (x) { if (set[x.id] && !x.deleted) { Object.assign(x, patch); touch(x); } });
    commit();
  }

  // ---- 记账账户 ----
  function addAccount(a) { touch(a); state.accounts.push(a); commit(); }
  function updateAccount(id, patch) {
    const a = state.accounts.find(function (x) { return x.id === id && !x.deleted; });
    if (a) { Object.assign(a, patch); touch(a); commit(); }
  }
  function deleteAccount(id) {
    const a = state.accounts.find(function (x) { return x.id === id && !x.deleted; });
    if (a) { a.deleted = true; touch(a); commit(); }
  }

  // ---- 记账分类 ----
  function addBookkeepingCategory(c) { touch(c); state.bookkeepingCategories.push(c); commit(); }
  function updateBookkeepingCategory(id, patch) {
    const c = state.bookkeepingCategories.find(function (x) { return x.id === id && !x.deleted; });
    if (c) { Object.assign(c, patch); touch(c); commit(); }
  }
  function deleteBookkeepingCategory(id) {
    const c = state.bookkeepingCategories.find(function (x) { return x.id === id && !x.deleted; });
    if (c) { c.deleted = true; touch(c); }
    // 关联流水归为未分类
    state.transactions.forEach(function (t) { if (t.categoryId === id && !t.deleted) { t.categoryId = null; touch(t); } });
    commit();
  }

  // ---- 流水 ----
  function addTransaction(t) { touch(t); state.transactions.push(t); commit(); }
  function updateTransaction(id, patch) {
    const t = state.transactions.find(function (x) { return x.id === id && !x.deleted; });
    if (t) { Object.assign(t, patch); touch(t); commit(); }
  }
  function deleteTransaction(id) {
    const t = state.transactions.find(function (x) { return x.id === id && !x.deleted; });
    if (t) { t.deleted = true; touch(t); commit(); }
  }

  // ---- 预算 ----
  function addBudget(b) { touch(b); state.budgets.push(b); commit(); }
  function updateBudget(id, patch) {
    const b = state.budgets.find(function (x) { return x.id === id && !x.deleted; });
    if (b) { Object.assign(b, patch); touch(b); commit(); }
  }
  function deleteBudget(id) {
    const b = state.budgets.find(function (x) { return x.id === id && !x.deleted; });
    if (b) { b.deleted = true; touch(b); commit(); }
  }

  // ---- 纪念日 ----
  function addMemorial(m) { touch(m); state.memorials.push(m); commit(); }
  function updateMemorial(id, patch) {
    const m = state.memorials.find(function (x) { return x.id === id && !x.deleted; });
    if (m) { Object.assign(m, patch); touch(m); commit(); }
  }
  function deleteMemorial(id) {
    const m = state.memorials.find(function (x) { return x.id === id && !x.deleted; });
    if (m) { m.deleted = true; touch(m); commit(); }
  }

  // ---- 客户商机（2.3.2）----
  const CU = window.CustomerUtil;

  function addCustomer(c) {
    const now = Date.now();
    const rec = Object.assign({
      // id 由 touch() 统一兜底补（缺 id 会在同步合并时挤成同一个 key，导致一批客户被清空）
      stage: 'lead',
      level: 'C', // 意向等级（A/B/C/D），驱动跟进节奏推荐
      contact: '', phone: '', owner: '', remark: '',
      amountHistory: [],
      stageHistory: [{ stage: 'lead', at: now }], // 初始阶段留痕
      createdAt: now,
    }, c);
    touch(rec);
    state.customers.push(rec);
    commit();
    return rec;
  }

  function updateCustomer(id, patch) {
    const c = state.customers.find(function (x) { return x.id === id && !x.deleted; });
    if (!c) return null;
    // 阶段变更走 changeStage，保证 stageHistory 留痕
    if (patch && patch.stage && patch.stage !== c.stage) {
      const changed = CU.changeStage(c, patch.stage, Date.now());
      Object.assign(c, changed);
      const rest = Object.assign({}, patch);
      delete rest.stage;
      Object.assign(c, rest);
    } else {
      Object.assign(c, patch);
    }
    touch(c);
    commit();
    return c;
  }

  function deleteCustomer(id) {
    const c = state.customers.find(function (x) { return x.id === id && !x.deleted; });
    if (!c) return;
    c.deleted = true;
    touch(c);
    // 级联软删除该客户的跟进记录
    state.followups.forEach(function (f) {
      if (f.customerId === id && !f.deleted) { f.deleted = true; touch(f); }
    });
    // 未完成的跟进待办一并软删除
    state.todos.forEach(function (t) {
      if (t.customerId === id && t.followupTag && !t.deleted && t.status !== 'done') {
        t.deleted = true; touch(t);
      }
    });
    commit();
  }

  // 调整金额（预估可多次；落单仅一次；增购需已赢单）
  function addCustomerAmount(id, entry) {
    const c = state.customers.find(function (x) { return x.id === id && !x.deleted; });
    if (!c) return null;
    if (entry && entry.kind === 'upsell' && !CU.canUpsell(c)) return null; // 未赢单不能增购
    const updated = CU.addAmount(c, entry || {});
    if (updated === c) return null; // 被拒绝（非法值 / 重复落单）
    Object.assign(c, updated);
    touch(c);
    commit();
    return c;
  }

  // ---- 跟进记录（核心业务：记录跟进 → 自动生成/更新「跟进待办」）----
  function recordFollowup(customerId, data) {
    const c = state.customers.find(function (x) { return x.id === customerId && !x.deleted; });
    if (!c) return null;
    const now = Date.now();
    const d = data || {};

    const fu = {
      id: d.id || window.Utils.genId(),
      customerId: customerId,
      at: d.at != null ? d.at : now,
      method: d.method || 'phone',
      content: d.content ? String(d.content).slice(0, 2000) : '',
      nextAt: d.nextAt != null ? d.nextAt : null, // ★ 下次跟进时间
      nextPlan: d.nextPlan ? String(d.nextPlan).slice(0, 500) : '',
    };
    touch(fu);
    state.followups.push(fu);

    // 自动生成／更新跟进待办：deadline = 下次跟进时间 → 直接复用待办提醒与规划能力
    let todo = null;
    if (fu.nextAt != null) {
      const existing = state.todos.find(function (t) {
        return t.customerId === customerId && t.followupTag && !t.deleted && t.status !== 'done';
      });
      const built = CU.buildFollowupTodo(c, fu, { now: now });
      if (existing) {
        existing.title = built.title;
        existing.description = built.description;
        existing.deadline = built.deadline;
        existing.followupId = fu.id;
        touch(existing);
        todo = existing;
      } else {
        touch(built);
        state.todos.push(built);
        todo = built;
      }
      fu.todoId = todo.id;
    }

    commit();
    return { followup: fu, todo: todo };
  }

  function updateFollowup(id, patch) {
    const f = state.followups.find(function (x) { return x.id === id && !x.deleted; });
    if (!f) return null;
    Object.assign(f, patch);
    touch(f);
    commit();
    return f;
  }

  function deleteFollowup(id) {
    const f = state.followups.find(function (x) { return x.id === id && !x.deleted; });
    if (!f) return;
    f.deleted = true;
    touch(f);
    commit();
  }

  return {
    get: get,
    getRaw: getRaw,
    subscribe: subscribe,
    set: set,
    addCategory: addCategory,
    updateCategory: updateCategory,
    deleteCategory: deleteCategory,
    addEvent: addEvent,
    updateEvent: updateEvent,
    deleteEvent: deleteEvent,
    addTodo: addTodo,
    updateTodo: updateTodo,
    deleteTodo: deleteTodo,
    deleteTodos: deleteTodos,
    updateTodos: updateTodos,
    addAccount: addAccount,
    updateAccount: updateAccount,
    deleteAccount: deleteAccount,
    addBookkeepingCategory: addBookkeepingCategory,
    updateBookkeepingCategory: updateBookkeepingCategory,
    deleteBookkeepingCategory: deleteBookkeepingCategory,
    addTransaction: addTransaction,
    updateTransaction: updateTransaction,
    deleteTransaction: deleteTransaction,
    addBudget: addBudget,
    updateBudget: updateBudget,
    deleteBudget: deleteBudget,
    addMemorial: addMemorial,
    updateMemorial: updateMemorial,
    deleteMemorial: deleteMemorial,
    addCustomer: addCustomer,
    updateCustomer: updateCustomer,
    deleteCustomer: deleteCustomer,
    addCustomerAmount: addCustomerAmount,
    recordFollowup: recordFollowup,
    updateFollowup: updateFollowup,
    deleteFollowup: deleteFollowup,
  };
})();
