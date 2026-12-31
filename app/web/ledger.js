/* 行程切割 / 充电检测 —— 从 deepal_collector.py 移植 (2026-12-29 版本)。
 * 与采集器的区别: 采集器增量处理、状态存 meta; 这里每次用全量样本重算。
 * 采样封顶 120 天, 全量重算的代价可接受, 且不再有"状态跨轮丢失"这类问题。 */
const Ledger = (() => {
  const PARK_SPEED = 1.0;      // km/h
  const PARK_SECS = 180;       // 停车满 3 分钟 = 行程结束
  const GAP_SECS = 900;        // 采样断档 15 分钟 = 车休眠
  const DEFAULT_TARIFF = [[23, 7, 0.31], [7, 17, 0.58], [17, 23, 0.68]];
  // 说明: 这里没有"默认电池容量"。深蓝云端不提供这个数据, 各车型也不同。
  // 容量有两个来源: 用户在设置里填写的值(优先), 以及 App 用充电记录测算的值(见文件末尾的 measureCapacity)

  const num = (v, lo, hi) => {
    if (v == null || v === 255 || v === 254 || v === 8191) return null;
    const f = Number(v);
    if (!isFinite(f) || f < lo || f > hi) return null;
    return f;
  };
  // 有效电量: 优先 remainPower(0-100); soc 在这辆车上恒为 255(无效占位)
  const socOf = p => (p.soc != null && p.soc >= 0 && p.soc <= 100) ? p.soc : null;

  function haversine(a, b) {
    const R = 6371, toR = Math.PI / 180;
    const dLat = (b.lat - a.lat) * toR, dLng = (b.lng - a.lng) * toR;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  // ---- 行程 ----
  function splitTrips(samples) {
    const trips = [];
    let start = null, parkSince = null;
    for (const p of samples) {
      // 行驶中: 速度>1, 或 carStatus 非 2(驻车熄火)。上电后起步前、到达后熄火前车速都是 0, 但属于这趟行程
      const odo = num(p.odo, 0, 1e7), spd = num(p.speed, 0, 300);
      const moving = (spd != null && spd > PARK_SPEED) || (p.cs != null && p.cs !== 2);
      if (moving) {
        if (!start) start = p;
        parkSince = null;
      } else if (start) {
        if (parkSince == null) parkSince = p.ts;
        else if (p.ts - parkSince >= PARK_SECS) {
          const dist = (odo != null && num(start.odo, 0, 1e7) != null) ? +(odo - start.odo).toFixed(2) : null;
          if (dist == null || dist >= 0.05) {
            trips.push({
              start: start.ts, end: parkSince, dist,
              a: { lat: start.lat, lng: start.lng }, b: { lat: p.lat, lng: p.lng },
            });
          }
          start = null; parkSince = null;
        }
      }
    }
    return { trips, open: start };
  }

  // ---- 充电 ----
  const isCharging = p => p.gun === 1 || p.batt === 1 || p.batt === 2 || p.charge === 1;

  function tariffPrice(ts, tariff) {
    const h = new Date(ts * 1000).getHours();
    for (const [s, e, price] of tariff) {
      if (s < e && h >= s && h < e) return price;
      if (s > e && (h >= s || h < e)) return price;   // 跨午夜
    }
    return tariff.length > 1 ? tariff[1][2] : 0.58;
  }
  // 跨时段按小时切片计费, 假设电量在充电时长内均匀增加
  function tariffCost(startTs, endTs, kwh, tariff) {
    if (!kwh || endTs <= startTs) return null;
    const total = endTs - startTs;
    let cost = 0, t = startTs;
    while (t < endTs) {
      const d = new Date(t * 1000);
      const boundary = new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 1, 0, 0).getTime() / 1000;
      const segEnd = Math.min(endTs, boundary);
      cost += kwh * ((segEnd - t) / total) * tariffPrice(t, tariff);
      t = segEnd;
    }
    return +cost.toFixed(2);
  }
  // 断档后按断档前的充电速率插值估算结束时间; 取不到速率按 0.5%/min
  function estimateEnd(samples, lastIdx, deltaSoc) {
    const last = samples[lastIdx];
    const pts = [];
    for (let i = lastIdx; i >= 0 && last.ts - samples[i].ts <= 3600; i--) {
      const s = socOf(samples[i]);
      if (s != null) { pts.push([samples[i].ts, s]); if (pts.length >= 8) break; }
    }
    if (pts.length >= 2) {
      const [t1, s1] = pts[0], [t0, s0] = pts[pts.length - 1];
      const dtMin = (t1 - t0) / 60, ds = s1 - s0;
      if (dtMin > 0 && ds > 0) return last.ts + deltaSoc / (ds / dtMin) * 60;
    }
    return last.ts + deltaSoc / 0.5 * 60;
  }

  // capacity: 电池容量(kWh), 用于把电量百分比换算成度数。用户在设置里填写的值;
  // 没有传(或为 0)时不估算电量, 只记录起止时间和电量百分比。
  // 以前这里有一个 31.7 的默认值, 但那只是某一款车的电池容量, 对别的车型是错的, 所以不再使用默认容量
  function detectCharges(samples, opts = {}) {
    const capacity = opts.capacity > 0 ? opts.capacity : 0;
    const tariff = opts.tariff || DEFAULT_TARIFF;
    const events = [];
    let start = null, lastChg = -1;
    const close = (endTs, endSoc, inferred) => {
      if (start.soc != null && endSoc != null) {
        const d = Math.max(0, endSoc - start.soc);
        const kwh = capacity ? +(d / 100 * capacity).toFixed(2) : null;
        events.push({ start: start.ts, end: endTs, socA: start.soc, socB: endSoc, kwh,
          cost: kwh != null ? tariffCost(start.ts, endTs, kwh, tariff) : null, inferred: !!inferred });
      } else {
        events.push({ start: start.ts, end: endTs, socA: start.soc, socB: endSoc, kwh: null, cost: null, inferred: !!inferred });
      }
    };
    for (let i = 0; i < samples.length; i++) {
      const p = samples[i];
      if (isCharging(p)) {
        lastChg = i;
        if (!start) start = { ts: p.ts, soc: socOf(p) };
      } else if (start) {
        const last = samples[lastChg];
        if (p.ts - last.ts > GAP_SECS) {
          // 车在充电中途休眠, 断档后醒来枪已拔: 结束点落在断档里
          let estEnd = null, full = false;
          const mins = num(last.mins, 0, 600);
          // 走到这里说明没有 BMS 倒计时, 且 SOC 没有可插值的增长; nowSoc 与 lastSoc 至少其一非空
          const nowSoc = socOf(p) ?? socOf(last), lastSoc = socOf(last) ?? nowSoc;
          if (mins != null) { estEnd = last.ts + mins * 60; full = true; }   // BMS 倒计时归零 = 充到目标
          else if (nowSoc != null && lastSoc != null && nowSoc > lastSoc) estEnd = estimateEnd(samples, lastChg, nowSoc - lastSoc);
          if (estEnd) close(Math.max(Math.min(estEnd, p.ts - 60), last.ts + 60), 100, true);
          else {
            // 没有倒计时也没法插值: 充满按 100, 否则取唤醒值与断档前值的较大者
            const endSoc = nowSoc >= 99 ? 100 : Math.max(nowSoc, lastSoc);
            close(last.ts, endSoc, true);
          }
        } else {
          close(p.ts, socOf(p), false);
        }
        start = null;
      }
    }
    return { events, open: start };
  }

  // 一次充电的电费: 按充电起止时间跨越的时段分别计价(电量按时长比例分摊)
  const chargeCost = (startTs, endTs, kwh, tariff) => tariffCost(startTs, endTs, kwh, tariff || DEFAULT_TARIFF);

  // ---- 行驶费用(估算) ----
  // 深蓝云端每趟行程带"百公里电耗"和"百公里油耗", 但不带用了多少度电、多少升油, 所以费用只能估算。
  // 油耗只在增程(或混动)车型烧过油时才有值, 纯电车型恒为 0: 算不算油费只看数据, 不看车型。
  //   电: 行驶用电 = 纯电里程 × 百公里电耗 ÷ 100, 电费按行驶时段的电价计(与充电页同一套分时电价)。
  //       按纯电里程而不是总里程: 增程车烧油的那段路, 电由发动机带动发出, 不是充电充来的, 不该再算一遍电费。
  //   油: 用油量 = 烧油里程 × 百公里油耗 ÷ 100。逐趟数据只有百公里油耗、没有烧油里程(它只在每日汇总里),
  //       所以把当天烧油里程按里程比例分摊给当天有油耗的各趟。
  // oilPrice 没填(为 0)时不算油费, 这时 oil 为 null。纯电行程(油耗为 0)的 oil 恒为 null。
  // 返回与 trips 等长的数组, 每项 {kwh, elec, oilKm, lit, oil}, 金额单位为元
  function tripCosts(trips, day, tariff, oilPrice) {
    const tot = (list, f) => list.reduce((a, t) => a + (f(t) || 0), 0);
    const fired = trips.filter(t => (t.oil100 || 0) > 0);
    // 当天的烧油里程: 以每日汇总为准; 没有汇总(只用本机采样)时, 按有油耗的那些趟的里程全算烧油
    let dayOil = fired.length ? tot(fired, t => t.km) : 0;
    if (fired.length && day && isFinite(day.oilKm)) dayOil = Math.max(0, Math.min(day.oilKm, dayOil));
    const firedKm = tot(fired, t => t.km);
    return trips.map(t => {
      const km = isFinite(t.km) && t.km > 0 ? t.km : 0;
      const oilKm = fired.includes(t) && firedKm > 0 ? dayOil * km / firedKm : 0;
      const elecKm = Math.max(0, km - oilKm);
      const kwh = elecKm * (t.kwh100 || 0) / 100;
      const elec = tariffCost(t.start, t.end, kwh, tariff || DEFAULT_TARIFF);
      const lit = oilKm * (t.oil100 || 0) / 100;
      const oil = oilPrice > 0 && lit > 0 ? lit * oilPrice : null;
      return { kwh, elec, oilKm, lit, oil };
    });
  }

  // 按天的行驶费用(估算), 用于按年查看和油电对比: 逐趟明细只保留在最近几个月, 每日汇总则是全部历史都有。
  // 与 tripCosts 同一套口径: 行驶用电 = 纯电里程 × 百公里电耗 ÷ 100, 用油量 = 烧油里程 × 百公里油耗 ÷ 100。
  // 一天里的行程可能跨多个电价时段, 这里不知道每趟的时间, 所以按整天的电量乘以当天 24 小时的平均电价。
  // day: {km, oilKm, kwh100, oil100}。返回 {kwh, elec, lit, oil}; 没有烧油里程(纯电)时 lit 和 oil 为 0 / null
  function dayCost(day, tariff, oilPrice) {
    const km = isFinite(day.km) && day.km > 0 ? day.km : 0;
    const oilKm = isFinite(day.oilKm) && day.oilKm > 0 ? Math.min(day.oilKm, km) : 0;
    const elecKm = Math.max(0, km - oilKm);
    const kwh = elecKm * (day.kwh100 || 0) / 100;
    let avg = 0, t = new Date(); t.setHours(0, 0, 0, 0);
    const t0 = Math.floor(t.getTime() / 1000);
    for (let h = 0; h < 24; h++) avg += tariffPrice(t0 + h * 3600, tariff || DEFAULT_TARIFF);
    const elec = kwh * avg / 24;
    const lit = oilKm * (day.oil100 || 0) / 100;
    const oil = oilPrice > 0 && lit > 0 ? +(lit * oilPrice).toFixed(2) : null;
    return { kwh, elec, lit, oil };
  }
  // 同样的里程如果全靠烧油要花多少油费: 里程 × 对比油耗 ÷ 100 × 油价
  const fuelOnlyCost = (km, fuel100, oilPrice) => oilPrice > 0 && fuel100 > 0 && km > 0 ? km * fuel100 / 100 * oilPrice : null;

  // ---- 电池容量测算 ----
  // 深蓝云端不提供电池容量(车辆信息、车况、充电报告里都没有这个字段)。
  // 做法: 用一次充电"充进去多少度电"(云端充电报告有准确值) ÷ "这次充电前后电量百分比涨了多少"(本机采样) = 实际可用容量。
  // 只有本机采样恰好覆盖了一次充电的"开始前"和"结束后"时才算得出, 所以 App 打开着、车辆正在充电时才会积累样本。
  // 对一次充电测算: 充电开始前(3 小时内)有一个电量读数, 结束后(3 小时内)有一个读数, 且电量确实上升。
  // 充电期间如果有行驶等耗电, 测出的容量会偏大, 所以还要求这次充电期间没有行驶。
  // 返回 {kwh: 测算容量} 或 null(采样不够)
  function capacityFrom(samples, start, end, kwh) {
    if (!(kwh > 0.5) || end <= start) return null;
    let before = null, after = null;
    for (const p of samples) {
      if (p.soc == null) continue;
      if (p.ts >= start - 3 * 3600 && p.ts <= start + 600 && (!before || p.ts > before.ts)) before = p;
      if (p.ts >= end - 600 && p.ts <= end + 3 * 3600 && (!after || p.ts < after.ts)) after = p;
    }
    if (!before || !after) return null;
    const dSoc = after.soc - before.soc;
    // 百分比是整数, 涨幅太小时量化误差很大(只涨 1% 时误差可达 100%), 只采用涨幅足够大的样本
    if (dSoc < 20) return null;
    // 充电前读数到充电后读数之间, 总里程有变化说明期间开过车(有耗电), 这个样本不准
    const odoA = before.odo, odoB = after.odo;
    if (isFinite(odoA) && isFinite(odoB) && Math.abs(odoB - odoA) > 0.3) return null;
    return { kwh: kwh / (dSoc / 100), dSoc, socA: before.soc, socB: after.soc };
  }
  // 用全部已知充电记录测算容量。各次结果的中位数(比平均更不受个别异常样本影响)。
  // 单次测算可能受采样误差影响(例如"充电前"的读数其实取在 charging 已开始之后),
  // 所以要求至少 minN 次结果相互接近(落在中位数 ±20% 以内)才认为可信。返回 {kwh, n} 或 null
  function measureCapacity(samples, charges, minN = 2) {
    const vals = charges.map(c => capacityFrom(samples, c.start, c.end, c.kwh)).filter(Boolean).map(r => r.kwh).sort((a, b) => a - b);
    if (vals.length < minN) return null;
    const m = vals.length >> 1;
    const mid = vals.length % 2 ? vals[m] : (vals[m - 1] + vals[m]) / 2;
    const agree = vals.filter(v => Math.abs(v - mid) <= mid * 0.2);
    if (agree.length < minN) return null;
    return { kwh: +mid.toFixed(1), n: agree.length };
  }

  return { splitTrips, detectCharges, haversine, chargeCost, tripCosts, dayCost, fuelOnlyCost, capacityFrom, measureCapacity, DEFAULT_TARIFF };
})();
