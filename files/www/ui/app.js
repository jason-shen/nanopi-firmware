'use strict';

const $ = s => document.querySelector(s);
const main = $('main');
const NOBODY = '0'.repeat(32);
let sid = sessionStorage.sid || NOBODY;

// ---- ubus

class Denied extends Error {}

async function call(object, method, args = {}, timeout = 8000) {
	const res = await fetch('/ubus', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		signal: AbortSignal.timeout(timeout),
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'call', params: [sid, object, method, args] }),
	});
	if (!res.ok) throw new Error(`The router answered with HTTP ${res.status}`);
	const { result, error } = await res.json();
	if (error) throw error.code === -32002 ? new Denied('Please sign in again') : new Error(error.message);
	if (result[0]) throw Object.assign(new Error(`${object} ${method} failed (code ${result[0]})`), { code: result[0] });
	return result[1] || {};
}

const uci = async (config, type) => Object.values((await call('uci', 'get', type ? { config, type } : { config })).values || {});
const readFile = path => call('file', 'read', { path }).then(r => r.data, () => null);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Runs the edits, then applies them with rpcd's rollback armed. If the new
// config cuts us off, confirm never arrives and the router restores the old one.
async function save(edits, { rollback = true } = {}) {
	const touched = new Set();
	try {
		for (const [method, args] of edits) {
			touched.add(args.config);
			await call('uci', method, args);
		}
	} catch (e) {
		for (const config of touched) await call('uci', 'revert', { config }).catch(() => {});
		throw e;
	}
	try {
		await call('uci', 'apply', { rollback, timeout: 30 });
	} catch (e) {
		if (e.code === 5) return; // nothing differed from the saved config
		throw e;
	}
	if (!rollback) return;
	// apply returns before the services restart. Confirming in that gap would
	// approve a config that is about to cut us off.
	await sleep(touched.has('network') || touched.has('firewall') ? 6000 : 1500);
	for (const end = Date.now() + 60000; Date.now() < end; await sleep(2000)) {
		try { await call('uci', 'confirm'); return; } catch (e) {
			if (e instanceof Denied) throw e;
			if (e.code === 5) throw new Error('Those settings cut the connection, so the router went back to the previous ones');
		}
	}
	throw new Error('The router hasn’t come back. Check the cables, then reload this page');
}

// ---- small DOM helpers

function h(tag, props = {}, ...kids) {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
		else if (v === true) el.setAttribute(k, '');
		else if (v !== false && v != null) el.setAttribute(k, v);
	}
	el.append(...kids.flat().filter(k => k != null && k !== false));
	return el;
}
function s(tag, props, ...kids) {
	const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [k, v] of Object.entries(props)) el.setAttribute(k, v);
	el.append(...kids);
	return el;
}

let toastTimer;
function toast(text) {
	$('#toast').textContent = text;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => $('#toast').textContent = '', 5000);
}

function field(label, name, value = '', props = {}, hint) {
	return h('label', {}, label, h('input', { name, id: 'f-' + name, value, autocomplete: 'off', ...props }), hint && h('small', {}, hint));
}
function choice(label, name, value, options) {
	return h('label', {}, label, h('select', { name, id: 'f-' + name },
		options.map(([v, text]) => h('option', { value: v, selected: v === value }, text))));
}

function form(kids, submit, onsave, props = {}) {
	const busy = submit === 'Sign in' ? 'Signing in…' : 'Working…';
	const button = h('button', {}, submit);
	const error = h('span', { class: 'bad', role: 'alert' });
	return h('form', {
		...props,
		async onsubmit(e) {
			e.preventDefault();
			button.disabled = true;
			button.textContent = busy;
			error.textContent = '';
			try { await onsave(Object.fromEntries(new FormData(e.target))); }
			catch (err) { if (err instanceof Denied) return signIn(); error.textContent = err.message; }
			finally { button.disabled = false; button.textContent = submit; }
		},
	}, kids, h('div', { class: 'row' }, button, props.extra, error));
}

function dialog(title, ...kids) {
	const d = $('#dialog');
	d.replaceChildren(h('h2', {}, title), ...kids);
	d.showModal();
	return () => d.close();
}
const cancel = () => h('button', { type: 'button', class: 'plain', onclick: () => $('#dialog').close() }, 'Cancel');

function ask(title, text, yes, action) {
	const close = dialog(title, h('p', {}, text), form([], yes, async () => { await action(); close(); }, { extra: cancel() }));
}

const IP = '((25[0-5]|2[0-4]\\d|1?\\d?\\d)(\\.|$)){4}';
const PORT = '\\d{1,5}(-\\d{1,5})?';

function rate(bytes) {
	const bits = bytes * 8;
	if (bits < 1e6) return `${Math.round(bits / 1e3)} kb/s`;
	if (bits < 1e9) return `${(bits / 1e6).toFixed(bits < 1e7 ? 1 : 0)} Mb/s`;
	return `${(bits / 1e9).toFixed(2)} Gb/s`;
}
function size(b) {
	const i = b < 1 ? 0 : Math.min(4, Math.floor(Math.log2(b) / 10));
	return `${(b / 1024 ** i).toFixed(i > 2 ? 1 : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][i]}`;
}
function span(sec) {
	const d = Math.floor(sec / 86400), hr = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60;
	return d ? `${d} d ${hr} h` : hr ? `${hr} h ${m} min` : m ? `${m} min` : 'under a minute';
}

// ---- data

async function devices() {
	const [{ dhcp_leases = [] }, hints, neigh, saved] = await Promise.all([
		call('luci-rpc', 'getDHCPLeases'),
		call('luci-rpc', 'getHostHints'),
		call('file', 'exec', { command: '/sbin/ip', params: ['-4', 'neigh', 'show'] }).catch(() => ({})),
		uci('dhcp', 'host'),
	]);
	const { interface: nets } = await call('network.interface', 'dump');
	const lan = nets.find(n => n.interface === 'lan');
	const all = new Map();
	const at = mac => {
		mac = mac.toUpperCase();
		if (!all.has(mac)) all.set(mac, { mac });
		return all.get(mac);
	};
	for (const l of dhcp_leases) if (l.macaddr) Object.assign(at(l.macaddr), { name: l.hostname, ip: l.ipaddr });
	for (const line of (neigh.stdout || '').split('\n')) {
		const m = line.match(/^(\S+) dev (\S+) .*?lladdr (\S+).* (\w+)\s*$/);
		if (!m || m[2] !== lan?.l3_device) continue;
		const d = at(m[3]);
		d.ip ||= m[1];
		d.state = m[4] === 'STALE' ? 'idle' : m[4] === 'FAILED' ? undefined : 'on';
	}
	for (const r of saved) for (const mac of [r.mac].flat()) if (mac) {
		const d = at(mac);
		d.saved = r;
		d.name = r.name || d.name;
		d.ip ||= r.ip;
	}
	for (const d of all.values()) d.name ||= hints[d.mac]?.name;
	const rank = { on: 0, idle: 1 };
	return [...all.values()].sort((a, b) => (rank[a.state] ?? 2) - (rank[b.state] ?? 2) || (a.name || '~').localeCompare(b.name || '~'));
}

const label = d => d.name || d.ip || d.mac;
const STATE = { on: 'Active', idle: 'Idle' };

function linkSpeed(dev) {
	const mbit = dev?.link?.speed;
	return !dev?.link?.carrier ? 'No cable' : mbit > 0 ? (mbit >= 1000 ? `${mbit / 1000} Gb/s link` : `${mbit} Mb/s link`) : 'Connected';
}

// ---- overview

const history = [];
let lastBytes, lastCpu, lastDevice;

async function overview() {
	const title = h('h1', {}, 'Checking the connection');
	const map = s('svg', { id: 'map', role: 'img' });
	const down = h('b', {}, '–'), up = h('b', {}, '–');
	const chart = h('div', { class: 'chart' });
	const facts = h('dl', { class: 'facts' });
	main.replaceChildren(title, map,
		h('div', { class: 'rates' },
			h('div', {}, down, h('span', {}, h('i', { style: 'background:var(--blue)' }), 'Download')),
			h('div', {}, up, h('span', {}, h('i', { style: 'background:var(--orange)' }), 'Upload'))),
		chart, facts);

	const board = await call('system', 'board');
	let list = await devices(), tick = 0;

	return async function refresh() {
		if (tick++ % 5 === 4) list = await devices();
		const [{ interface: nets }, devs, info, stat, temp] = await Promise.all([
			call('network.interface', 'dump'), call('luci-rpc', 'getNetworkDevices'), call('system', 'info'),
			readFile('/proc/stat'), readFile('/sys/class/thermal/thermal_zone0/temp'),
		]);
		const wan = nets.find(n => n.interface === 'wan'), lan = nets.find(n => n.interface === 'lan');
		const wanDev = devs[wan?.device];
		const online = !!wan?.up;
		title.textContent = online ? 'You’re online' : !wan ? 'No internet port is set up' : wanDev?.link?.carrier ? 'No internet connection' : 'The internet cable is unplugged';

		const now = Date.now(), st = devs[wan?.l3_device]?.stats;
		if (lastDevice !== wan?.l3_device) { lastBytes = null; history.length = 0; lastDevice = wan?.l3_device; }
		if (st) {
			if (lastBytes && now > lastBytes.t) {
				const dt = (now - lastBytes.t) / 1000;
				history.push({ t: now, rx: Math.max(0, st.rx_bytes - lastBytes.rx) / dt, tx: Math.max(0, st.tx_bytes - lastBytes.tx) / dt });
				if (history.length > 90) history.shift();
			}
			lastBytes = { t: now, rx: st.rx_bytes, tx: st.tx_bytes };
		}
		const last = history.at(-1);
		down.textContent = last ? rate(last.rx) : '–';
		up.textContent = last ? rate(last.tx) : '–';

		drawMap(map, {
			online,
			wan: wan?.['ipv4-address']?.[0]?.address || linkSpeed(wanDev),
			host: board.hostname,
			lan: lan?.['ipv4-address']?.[0]?.address || '',
			list: list.filter(d => d.state),
		});
		drawChart(chart);

		let cpu = null;
		if (stat) {
			const n = stat.split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
			const total = n.reduce((a, b) => a + b, 0), idle = n[3] + n[4];
			if (lastCpu && total > lastCpu.total) cpu = 100 * (1 - (idle - lastCpu.idle) / (total - lastCpu.total));
			lastCpu = { total, idle };
		}
		const mem = info.memory, root = info.root;
		const rows = [
			['Processor', cpu == null ? '–' : `${Math.round(cpu)}%`, `Load ${(info.load[0] / 65536).toFixed(2)}`],
			['Memory', `${Math.round(100 * (1 - mem.available / mem.total))}%`, `${size(mem.available)} free`],
			temp && ['Temperature', `${Math.round(temp / 1000)} °C`, temp > 80000 ? 'Hot, check airflow' : 'Processor'],
			['Storage', `${Math.round(100 * root.used / root.total)}%`, `${size(root.avail * 1024)} free`],
			['WAN port', linkSpeed(wanDev), wan?.up ? `Up for ${span(wan.uptime)}` : 'Down'],
			['Running for', span(info.uptime), `OpenWrt ${board.release.version}`],
		].filter(Boolean);
		facts.replaceChildren(...rows.map(([k, v, sub]) => h('div', {}, h('dt', {}, k), h('dd', {}, v, h('small', {}, sub)))));
	};
}

function drawMap(svg, { online, wan, host, lan, list }) {
	const W = svg.clientWidth || 900, narrow = W < 620;
	const shown = list.slice(0, list.length > 6 ? 5 : 6).map(d => [label(d), d.name ? d.ip || '' : '', d.state]);
	if (list.length > shown.length) shown.push([`${list.length - shown.length} more`, '', 'on']);
	if (!shown.length) shown.push(['No devices yet', 'Plug one into the LAN port', '']);
	const line = (d, stroke, dash) => s('path', { class: 'line', d, style: `stroke:${stroke}`, ...(dash && { 'stroke-dasharray': '1 16' }) });
	const stop = (x, y, r) => s('circle', { class: 'stop', cx: x, cy: y, r });
	const text = (x, y, cls, t, anchor = 'start') => {
		const max = Math.floor((anchor === 'middle' ? 200 : W - x) / 8.5);
		return s('text', { x, y, class: cls, 'text-anchor': anchor }, t.length > max ? t.slice(0, max - 1) + '…' : t);
	};
	const wanColor = online ? 'var(--blue)' : 'var(--red)';
	const out = [];
	let H;

	if (narrow) {
		const x = 18, hub = 104, first = 172, gap = 50;
		H = first + gap * (shown.length - 1) + 34;
		out.push(line(`M${x} 26V${hub}`, wanColor, !online));
		shown.forEach((_, i) => out.push(line(`M${x} ${hub}V${first + gap * i - 22}l22 22h14`, 'var(--ink)')));
		out.push(stop(x, 26, 9), text(x + 24, 23, 'name', 'Internet'), text(x + 24, 42, 'sub', wan));
		out.push(stop(x, hub, 13), text(x + 28, hub - 2, 'name', host), text(x + 28, hub + 17, 'sub', lan));
		shown.forEach(([name, sub], i) => {
			const y = first + gap * i;
			out.push(stop(x + 36, y, 7), text(x + 54, sub ? y - 1 : y + 5, 'name', name), text(x + 54, y + 17, 'sub', sub));
		});
	} else {
		const gap = 52, n = shown.length;
		H = Math.max(190, gap * n + 20);
		const mid = H / 2, hub = W * .42, end = W * .74;
		out.push(line(`M16 ${mid}H${hub}`, wanColor, !online));
		shown.forEach((_, i) => {
			const dy = (i - (n - 1) / 2) * gap;
			out.push(line(`M${hub} ${mid}h44l${Math.abs(dy)} ${dy}H${end}`, 'var(--ink)'));
		});
		out.push(stop(16, mid, 11), text(4, mid - 28, 'name', 'Internet'), text(4, mid + 38, 'sub', wan));
		out.push(stop(hub, mid, 17), text(hub - 8, mid - 34, 'name', host, 'end'), text(hub - 8, mid + 42, 'sub', lan, 'end'));
		shown.forEach(([name, sub], i) => {
			const y = mid + (i - (n - 1) / 2) * gap;
			out.push(stop(end, y, 8), text(end + 22, sub ? y - 2 : y + 5, 'name', name), text(end + 22, y + 17, 'sub', sub));
		});
	}
	svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
	svg.setAttribute('height', H);
	svg.setAttribute('aria-label', `Internet ${online ? 'connected' : 'not connected'}, ${list.length} devices on the network`);
	svg.replaceChildren(...out);
}

const SPAN = 180000;
let hoverX = null;

function drawChart(box) {
	if (!box.firstChild) {
		box.append(s('svg', { role: 'img', 'aria-label': 'Download and upload over the last three minutes' }), h('div', { class: 'tip', hidden: true }));
		box.onpointermove = e => { hoverX = e.clientX - box.getBoundingClientRect().left; drawChart(box); };
		box.onpointerleave = () => { hoverX = null; drawChart(box); };
	}
	const svg = box.firstChild, tip = box.lastChild;
	const W = svg.clientWidth;
	if (!W) return;
	const H = 220, top = 24, base = H - 24, now = history.at(-1)?.t || Date.now();
	const peak = Math.max(125000, ...history.map(p => Math.max(p.rx, p.tx))) * 8;
	const pow = 10 ** Math.floor(Math.log10(peak));
	const max = [1, 2, 5, 10].find(m => m * pow >= peak) * pow / 8;
	const x = t => W - 6 - (now - t) / SPAN * (W - 6), y = v => base - v / max * (base - top);
	const path = k => history.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p[k]).toFixed(1)}`).join('');
	const out = [0, .5, 1].flatMap(f => [
		s('line', { x1: 0, x2: W, y1: y(max * f), y2: y(max * f), style: 'stroke:var(--rule)' }),
		...(f ? [s('text', { x: 0, y: y(max * f) - 6 }, rate(max * f))] : []),
	]);
	out.push(s('text', { x: 0, y: H - 4 }, '3 min ago'), s('text', { x: W, y: H - 4, 'text-anchor': 'end' }, 'Now'));
	for (const [k, color] of [['tx', 'var(--orange)'], ['rx', 'var(--blue)']])
		if (history.length > 1) out.push(s('path', { d: path(k), fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', style: `stroke:${color}` }));

	const near = hoverX != null && history.reduce((a, p) => !a || Math.abs(x(p.t) - hoverX) < Math.abs(x(a.t) - hoverX) ? p : a, null);
	tip.hidden = !near;
	if (near) {
		const px = x(near.t);
		out.push(s('line', { x1: px, x2: px, y1: top, y2: base, style: 'stroke:var(--soft)' }));
		for (const [k, color] of [['tx', 'var(--orange)'], ['rx', 'var(--blue)']])
			out.push(s('circle', { cx: px, cy: y(near[k]), r: 5, 'stroke-width': 2, style: `fill:${color};stroke:var(--bg)` }));
		tip.textContent = `Down ${rate(near.rx)}, up ${rate(near.tx)}, ${Math.round((now - near.t) / 1000)} s ago`;
		tip.style.left = Math.max(0, Math.min(W - tip.offsetWidth, px - tip.offsetWidth / 2)) + 'px';
	}
	svg.replaceChildren(...out);
}

// ---- devices

async function devicesPage() {
	const list = h('ul', { class: 'list' }), count = h('h1', {}, 'Devices');
	main.replaceChildren(h('div', { class: 'head' }, h('div', {}, count,
		h('p', { class: 'soft' }, 'Give a device a name, or reserve an address so it never changes.'))), list);

	const edit = d => {
		const close = dialog(label(d), form([
			field('Name', 'name', d.name || '', { required: true, pattern: '[A-Za-z0-9]([A-Za-z0-9\\-]*[A-Za-z0-9])?', maxlength: 63 }, 'Letters, numbers and dashes'),
			field('Reserved address', 'ip', d.saved?.ip || '', { pattern: IP, placeholder: d.ip || '' }, 'Leave empty to let the router choose'),
		], 'Save', async v => {
			const edits = [];
			if (d.saved) {
				edits.push(['set', { config: 'dhcp', section: d.saved['.name'], values: v.ip ? { name: v.name, ip: v.ip } : { name: v.name } }]);
				if (!v.ip && d.saved.ip) edits.push(['delete', { config: 'dhcp', section: d.saved['.name'], option: 'ip' }]);
			} else edits.push(['add', { config: 'dhcp', type: 'host', values: { name: v.name, mac: d.mac, ...(v.ip && { ip: v.ip }) } }]);
			await save(edits);
			close();
			toast('Saved. The device picks up a new address when it reconnects.');
			await refresh();
		}, { extra: [cancel(), d.saved && h('button', { type: 'button', class: 'quiet', onclick: () => ask('Forget this device?', 'Its saved name and reserved address will be removed.', 'Forget', async () => {
			await save([['delete', { config: 'dhcp', section: d.saved['.name'] }]]);
			await refresh();
		}) }, 'Forget')].filter(Boolean) }));
	};

	async function refresh() {
		const all = await devices(), active = all.filter(d => d.state).length;
		count.textContent = all.length ? `${active} of ${all.length} devices connected` : 'No devices yet';
		list.replaceChildren(...all.map(d => h('li', {},
			h('div', {}, h('b', {}, h('span', { class: 'dot' + (d.state === 'on' ? ' on' : '') }), label(d)), h('small', {}, STATE[d.state] || 'Not connected')),
			h('div', {}, d.ip || '–', d.saved?.ip && h('small', {}, 'Reserved')),
			h('div', { class: 'soft' }, d.mac),
			h('button', { class: 'plain', onclick: () => edit(d) }, 'Edit'))));
	}
	return refresh;
}

// ---- internet and local network

function split(net) {
	const first = [net.ipaddr].flat()[0] || '';
	const [ip, bits] = first.split('/');
	const mask = bits ? [0, 8, 16, 24].map(s => (0xffffffff << (32 - bits) >>> (24 - s)) & 255).join('.') : net.netmask || '255.255.255.0';
	return { ip, mask, cidr: !!bits, list: Array.isArray(net.ipaddr) };
}
const prefix = mask => mask.split('.').reduce((n, o) => n + Number(o).toString(2).replaceAll('0', '').length, 0);

// Keeps whichever notation the config already uses. Writing a bare address
// over a CIDR one leaves the interface with a /32 and nobody can reach it.
function addressEdits(section, net, ip, mask) {
	const old = split(net);
	if (!old.cidr) return [['set', { config: 'network', section, values: { ipaddr: ip, netmask: mask } }]];
	const value = `${ip}/${prefix(mask)}`;
	return [['set', { config: 'network', section, values: { ipaddr: old.list ? [value, ...net.ipaddr.slice(1)] : value } }]];
}

async function networkPage() {
	const [nets, pools] = await Promise.all([uci('network', 'interface'), uci('dhcp', 'dhcp')]);
	const wan = nets.find(n => n['.name'] === 'wan'), lan = nets.find(n => n['.name'] === 'lan');
	const pool = pools.find(p => p.interface === 'lan');
	main.replaceChildren(h('h1', {}, 'Internet and network'));

	if (wan) {
		const w = split(wan), extra = h('div', { style: 'display:contents' });
		const type = choice('Connection type', 'proto', wan.proto, [['dhcp', 'Automatic (DHCP)'], ['pppoe', 'PPPoE'], ['static', 'Fixed address'],
			...(['dhcp', 'pppoe', 'static'].includes(wan.proto) ? [] : [[wan.proto, wan.proto]])]);
		const dns = [wan.dns || []].flat().join(' ');
		const show = proto => extra.replaceChildren(...{
			pppoe: [field('Username', 'username', wan.username, { required: true }), field('Password', 'password', wan.password, { required: true, type: 'password', autocomplete: 'new-password' })],
			static: [field('Address', 'ipaddr', w.ip, { required: true, pattern: IP }), field('Subnet mask', 'netmask', w.mask, { required: true, pattern: IP }), field('Gateway', 'gateway', wan.gateway, { required: true, pattern: IP })],
		}[proto] || []);
		type.querySelector('select').onchange = e => show(e.target.value);
		show(wan.proto);
		main.append(h('h2', {}, 'Internet'), form([type,
			field('DNS servers', 'dns', dns, { placeholder: 'From your provider', pattern: '[0-9a-fA-F.: ]*' }, 'Separate several with a space'), extra,
		], 'Save internet settings', async v => {
			const servers = v.dns.trim().split(/\s+/).filter(Boolean), section = 'wan', config = 'network';
			const drop = ['username', 'password', 'gateway', 'ipaddr', 'netmask', 'dns', 'peerdns'].filter(k => k in wan);
			const edits = drop.length ? [['delete', { config, section, options: drop }]] : [];
			const values = { proto: v.proto };
			if (v.proto === 'pppoe') Object.assign(values, { username: v.username, password: v.password });
			if (v.proto === 'static') Object.assign(values, { gateway: v.gateway });
			if (servers.length) Object.assign(values, { dns: servers, peerdns: '0' });
			edits.push(['set', { config, section, values }]);
			if (v.proto === 'static') edits.push(...addressEdits(section, wan, v.ipaddr, v.netmask));
			await save(edits);
			toast('Internet settings saved');
			go();
		}, { class: 'wide' }));
	}

	if (lan) {
		const l = split(lan);
		main.append(h('h2', {}, 'Local network'), form([
			field('Router address', 'ipaddr', l.ip, { required: true, pattern: IP }),
			field('Subnet mask', 'netmask', l.mask, { required: true, pattern: IP }),
			...(pool ? [
				field('First address to hand out', 'start', pool.start, { required: true, type: 'number', min: 2, max: 65000 }, 'Counted from the start of the network'),
				field('How many addresses', 'limit', pool.limit, { required: true, type: 'number', min: 1, max: 65000 }),
				field('Lease time', 'leasetime', pool.leasetime, { required: true, pattern: '\\d+[mhd]|infinite' }, 'For example 12h or 30m'),
			] : []),
		], 'Save network settings', async v => {
			const moved = v.ipaddr !== l.ip || v.netmask !== l.mask;
			const edits = moved ? addressEdits('lan', lan, v.ipaddr, v.netmask) : [];
			if (pool) edits.push(['set', { config: 'dhcp', section: pool['.name'], values: { start: v.start, limit: v.limit, leasetime: v.leasetime } }]);
			if (!moved) { await save(edits); toast('Network settings saved'); return go(); }
			// The browser can't confirm from the new address, so rollback would
			// always undo this change.
			ask('Move the router?', `It will answer at http://${v.ipaddr}/ and this page will stop working. Reconnect your computer to get a new address. There is no automatic undo.`, 'Move it', async () => {
				await save(edits, { rollback: false });
				setTimeout(() => location.href = `http://${v.ipaddr}/`, 6000);
				toast(`Opening http://${v.ipaddr}/ in a moment`);
			});
		}, { class: 'wide' }));
	}
}

// ---- PassWall 2

async function proxyPage() {
	const advanced = '/cgi-bin/luci/admin/services/passwall2/';
	const title = h('h1', {}, 'Proxy');
	const loading = h('p', { class: 'soft', role: 'status' }, 'Getting proxy settings…');
	main.replaceChildren(title, loading);
	const state = await call('r2s.proxy', 'status');
	if (!loading.isConnected) return;
	if (state.error) {
		loading.replaceWith(h('p', { class: 'bad' }, state.error), h('a', { href: advanced }, 'Open PassWall 2'));
		return;
	}

	const modes = [
		['global', 'Global Proxy', 'Route internet traffic through the selected node.'],
		['china', 'Bypass China', 'Connect directly to Chinese domains and IPs. Use the node for other destinations.'],
		['off', 'Direct (Off)', 'Turn off the main proxy and use your internet provider directly.'],
	];
	const active = modes.find(([id]) => id === state.mode)?.[1] || 'Custom LuCI settings';
	const status = state.mode === 'off' ? active : active + (state.running ? ' · Running' : ' · Not running');
	const picker = choice('Proxy node', 'node', state.node, [
		['', 'Choose a node'],
		...state.nodes.map(n => [n.id, n.name + ' · ' + n.protocol]),
	]);
	const select = picker.querySelector('select');
	const group = h('fieldset', { class: 'proxy-modes' }, h('legend', {}, 'Routing mode'),
		modes.map(([id, name, hint]) => h('label', { class: 'toggle' },
			h('input', { type: 'radio', name: 'mode', value: id, required: true, checked: state.mode === id,
				disabled: !state.nodes.length && id !== 'off', onchange: () => showNode(id) }),
			h('span', {}, name, h('small', {}, hint)))));
	function showNode(mode) {
		picker.hidden = select.disabled = mode === 'off' || !state.nodes.length;
		select.required = !select.disabled;
	}
	showNode(state.mode);
	const add = h('a', { href: advanced + 'node_list' }, 'Manage nodes in LuCI');
	const editor = form([
		state.mode === 'custom' && h('p', { class: 'note' }, 'A custom node is selected in LuCI. Applying a mode here replaces that selection.'),
		group, picker,
		!state.nodes.length && h('p', { class: 'note' }, 'Add a node or import a subscription in LuCI to enable the proxy.'),
		state.acl && h('p', { class: 'note' }, 'Device rules in PassWall 2 can override the main proxy, even when it’s off.'),
	], 'Apply changes', async v => {
		group.disabled = select.disabled = true;
		try {
			const result = await call('r2s.proxy', 'apply', { mode: v.mode, node: v.node || '' }, 35000);
			if (result.error) throw new Error(result.error);
			toast('Proxy settings saved');
			if (editor.isConnected) go();
		} finally {
			group.disabled = false;
			showNode(v.mode);
		}
	}, { class: 'proxy-form', extra: add });
	main.replaceChildren(title,
		h('p', { class: 'soft', role: 'status' }, h('span', { class: state.running ? 'dot on' : 'dot' }), status),
		editor,
		h('p', { class: 'soft' }, 'Changing modes or nodes can briefly interrupt connections. ',
			h('a', { href: advanced + 'settings' }, 'Advanced settings')));
}

// ---- port forwarding

async function portsPage() {
	const [rules, known] = await Promise.all([uci('firewall', 'redirect'), devices()]);
	const names = new Map(known.filter(d => d.ip).map(d => [d.ip, label(d)]));
	const list = rules.filter(r => (r.target || 'DNAT') === 'DNAT' && r.src === 'wan');
	const PROTO = [['tcp udp', 'TCP and UDP'], ['tcp', 'TCP'], ['udp', 'UDP']];
	const proto = r => [r.proto || 'tcp udp'].flat().join(' ');

	const add = () => {
		const close = dialog('Forward a port', form([
			field('Name', 'name', '', { required: true, maxlength: 60 }),
			field('Port on the internet side', 'src_dport', '', { required: true, pattern: PORT }, 'One port, or a range like 5000-5010'),
			field('Send to', 'dest_ip', '', { required: true, pattern: IP, list: 'known' }),
			h('datalist', { id: 'known' }, [...names].map(([ip, n]) => h('option', { value: ip }, n))),
			field('Port on the device', 'dest_port', '', { pattern: PORT }, 'Leave empty to use the same one'),
			choice('Protocol', 'proto', 'tcp udp', PROTO),
		], 'Add', async v => {
			await save([['add', { config: 'firewall', type: 'redirect', values: {
				name: v.name, src: 'wan', dest: 'lan', target: 'DNAT', proto: v.proto.split(' '),
				src_dport: v.src_dport, dest_ip: v.dest_ip, dest_port: v.dest_port || v.src_dport,
			} }]]);
			close();
			go();
		}, { extra: cancel() }));
	};

	main.replaceChildren(
		h('div', { class: 'head' }, h('div', {}, h('h1', {}, 'Port forwarding'),
			h('p', { class: 'soft' }, 'Lets people on the internet reach a device at home. Only open what you need.')), h('button', { onclick: add }, 'Forward a port')),
		list.length ? h('ul', { class: 'list' }, list.map(r => {
			const toggle = h('input', { type: 'checkbox', checked: r.enabled !== '0', 'aria-label': `${r.name || 'Rule'} enabled`, async onchange() {
				toggle.disabled = true;
				try { await save([['set', { config: 'firewall', section: r['.name'], values: { enabled: toggle.checked ? '1' : '0' } }]]); }
				catch (e) { toggle.checked = !toggle.checked; toast(e.message); }
				toggle.disabled = false;
			} });
			return h('li', {},
				h('div', {}, h('b', {}, r.name || 'Unnamed'), h('small', {}, PROTO.find(p => p[0] === proto(r))?.[1] || proto(r).toUpperCase())),
				h('div', {}, `Port ${r.src_dport || 'any'}`),
				h('div', {}, `${names.get(r.dest_ip) || r.dest_ip || 'This router'}`, h('small', {}, `Port ${r.dest_port || r.src_dport || 'any'}`)),
				h('div', { class: 'row' }, toggle, h('button', { class: 'quiet', onclick: () => ask(`Remove ${r.name || 'this rule'}?`, 'The port will be closed.', 'Remove', async () => {
					await save([['delete', { config: 'firewall', section: r['.name'] }]]);
					go();
				}) }, 'Remove')));
		})) : h('p', {}, 'No ports are open.'));
}

// ---- remote access

const ADMIN = 'https://login.tailscale.com/admin/machines';
const EXIT = '0.0.0.0/0';

async function tailscale(...params) {
	const r = await call('file', 'exec', { command: '/usr/sbin/tailscale', params });
	return { ...r, json: () => JSON.parse(r.stdout) };
}
async function tailscaleDo(...params) {
	const r = await tailscale(...params);
	if (r.code) throw new Error((r.stderr || r.stdout || 'Tailscale refused that').trim());
}

function network({ address, mask }) {
	const block = 2 ** (32 - mask);
	const base = Math.floor(address.split('.').reduce((n, o) => n * 256 + Number(o), 0) / block) * block;
	return [24, 16, 8, 0].map(s => Math.floor(base / 2 ** s) % 256).join('.') + '/' + mask;
}

function toggle(text, hint, on, change) {
	const box = h('input', { type: 'checkbox', checked: on, async onchange() {
		box.disabled = true;
		try { await change(box.checked); } catch (e) { box.checked = !box.checked; toast(e.message); }
		box.disabled = false;
	} });
	return h('label', { class: 'toggle' }, box, h('span', {}, text, h('small', {}, hint)));
}

async function remotePage() {
	const { interface: nets } = await call('network.interface', 'dump');
	const lan = nets.find(n => n.interface === 'lan')?.['ipv4-address']?.[0];
	const home = lan && network(lan);
	const viaTailscale = /^100\.|\.ts\.net$/.test(location.hostname);
	let shown;

	const intro = (title, ...kids) => main.replaceChildren(h('h1', {}, title), ...kids.filter(Boolean));
	const signOut = () => h('button', { class: 'quiet', onclick: () => ask('Sign out of Tailscale?', 'This router leaves your Tailscale network. You’ll have to sign in and approve it again.' + (viaTailscale ? ' You’re connected through Tailscale now, so this page will stop working.' : ''), 'Sign out', async () => {
		await tailscaleDo('logout');
		await refresh();
	}) }, 'Sign out');

	function signedOut() {
		const share = h('input', { type: 'checkbox', name: 'share', checked: true });
		intro('Reach home from anywhere',
			h('p', { class: 'soft' }, 'Sign in to Tailscale to open this router and your devices at home from your phone or laptop. No ports are opened to the internet.'),
			form([
				home && h('label', { class: 'toggle' }, share, h('span', {}, 'Share the home network', h('small', {}, `Devices on ${home} can be reached too, not only this router`))),
				h('details', {}, h('summary', {}, 'Use your own sign-in server'), field('Server address', 'server', '', { type: 'url', placeholder: 'https://' }, 'Leave empty to use tailscale.com')),
			], 'Sign in with Tailscale', async v => {
				// up waits for the browser part, so let it give up and read the link from status.
				const r = await tailscale('up', '--reset', '--timeout=5s', '--accept-dns=false',
					'--advertise-routes=' + (v.share ? home : ''), ...(v.server ? ['--login-server=' + v.server] : []));
				const { AuthURL, BackendState } = (await tailscale('status', '--json')).json();
				if (!AuthURL && BackendState !== 'Running') throw new Error(/timeout|context/.test(r.stderr) || !r.stderr ? 'Tailscale didn’t answer. Check that the router is online.' : r.stderr.trim());
				await refresh();
			}));
	}

	function running({ Self: self, Peer, CurrentTailnet }, prefs) {
		const offered = prefs.AdvertiseRoutes || [], approved = self.AllowedIPs || [];
		const official = !prefs.ControlURL || /tailscale\.com/.test(prefs.ControlURL);
		const console_ = official ? h('a', { href: ADMIN, target: '_blank', rel: 'noopener' }, 'Tailscale admin console') : 'your sign-in server';
		const waiting = [offered.includes(home) && !approved.includes(home) && 'sharing the home network', offered.includes(EXIT) && !approved.includes(EXIT) && 'the exit node'].filter(Boolean);
		const expires = self.KeyExpiry && new Date(self.KeyExpiry);
		const ip = self.TailscaleIPs?.[0];
		const peers = Object.values(Peer || {}).sort((a, b) => b.Online - a.Online || a.HostName.localeCompare(b.HostName));

		intro('Remote access is on',
			h('p', { class: 'soft' }, `Open this router from your other Tailscale devices at `, h('a', { href: `http://${ip}/` }, ip), CurrentTailnet?.Name ? `, signed in to ${CurrentTailnet.Name}.` : '.'),
			!self.Online && h('p', { class: 'bad' }, 'The router can’t reach Tailscale right now.'),
			waiting.length > 0 && h('p', { class: 'note' }, `Approve ${waiting.join(' and ')} in `, console_, ' before it works.'),
			expires && h('p', { class: 'note' }, `This sign-in runs out on ${expires.toLocaleDateString(undefined, { dateStyle: 'long' })}. Turn off key expiry for ${self.HostName} in `, console_, ' to keep it connected.'),
			h('div', { class: 'toggles' },
				home && toggle('Share the home network', `Reach every device on ${home}, not only this router`, offered.includes(home), async on => {
					await tailscaleDo('set', '--advertise-routes=' + (on ? home : ''));
					await refresh();
				}),
				toggle('Use home as an exit node', 'Lets your phone or laptop send all its internet traffic through this connection', offered.includes(EXIT), async on => {
					const open = (await uci('firewall', 'forwarding')).filter(f => f.src === 'tailscale' && f.dest === 'wan');
					if (on && !open.length) await save([['add', { config: 'firewall', type: 'forwarding', name: 'tailscale_wan', values: { src: 'tailscale', dest: 'wan' } }]]);
					await tailscaleDo('set', '--advertise-exit-node=' + on);
					if (!on && open.length) await save(open.map(f => ['delete', { config: 'firewall', section: f['.name'] }]));
					await refresh();
				})),
			h('div', { class: 'row' }, h('button', { class: 'plain', onclick: () => ask('Turn off remote access?', viaTailscale ? 'You’re connected through Tailscale now, so this page will stop working until someone at home turns it back on.' : 'You won’t be able to reach home until you turn it back on.', 'Turn off', async () => {
				await tailscaleDo('down');
				await refresh();
			}) }, 'Turn off'), signOut()),
			h('h2', {}, 'Your Tailscale devices'),
			peers.length ? h('ul', { class: 'list' }, peers.map(p => h('li', {},
				h('div', {}, h('b', {}, h('span', { class: 'dot' + (p.Online ? ' on' : '') }), p.HostName), h('small', {}, p.Online ? 'Online' : 'Offline')),
				h('div', {}, p.TailscaleIPs?.[0] || '–'), h('div', { class: 'soft' }, p.OS || ''), h('span')))) : h('p', {}, 'None yet. Install Tailscale on your phone or laptop and sign in with the same account.'));
	}

	async function refresh() {
		const [st, prefs] = (await Promise.all([tailscale('status', '--json'), tailscale('debug', 'prefs')])).map(r => {
			if (!r.stdout) throw new Error('Tailscale isn’t running');
			return r.json();
		});
		const state = st.BackendState;
		// Redrawing on every poll would wipe a half-filled form.
		const key = JSON.stringify([state, st.AuthURL, prefs.AdvertiseRoutes, st.Self?.AllowedIPs, st.Self?.Online, st.Self?.KeyExpiry, st.Self?.TailscaleIPs, Object.values(st.Peer || {}).map(p => [p.HostName, p.Online])]);
		if (key === shown || main.querySelector('.toggles input:disabled')) return;
		shown = key;
		if (state === 'Running') running(st, prefs);
		else if (state === 'Starting') intro('Connecting', h('p', { class: 'soft' }, 'Waiting for Tailscale.'));
		else if (state === 'Stopped') intro('Remote access is off', h('p', { class: 'soft' }, 'This router is signed in to Tailscale but not connected.'), form([], 'Turn on', async () => {
			// With any flag at all, up insists on every other setting too.
			await tailscaleDo('up');
			await refresh();
		}, { extra: signOut() }));
		else if (state === 'NeedsMachineAuth') intro('Waiting for approval', h('p', {}, 'Approve this router in the ', h('a', { href: ADMIN, target: '_blank', rel: 'noopener' }, 'Tailscale admin console'), '. This page updates by itself.'));
		else if (/^https?:/.test(st.AuthURL)) intro('Finish signing in',
			h('p', { class: 'soft' }, 'Open the sign-in page and approve this router. This page updates by itself.'),
			h('div', { class: 'row' }, h('a', { class: 'button', href: st.AuthURL, target: '_blank', rel: 'noopener' }, 'Open the sign-in page')));
		else signedOut();
	}
	return refresh;
}

// ---- system

function passwordForm(done, extra) {
	return form([
		field('New password', 'a', '', { type: 'password', required: true, minlength: 8, autocomplete: 'new-password' }, 'At least 8 characters'),
		field('Repeat it', 'b', '', { type: 'password', required: true, autocomplete: 'new-password' }),
	], 'Set password', async v => {
		if (v.a !== v.b) throw new Error('The two passwords don’t match');
		const { result } = await call('luci', 'setPassword', { username: 'root', password: v.a });
		if (!result) throw new Error('The router refused that password');
		done();
	}, { extra });
}

async function systemPage() {
	const [conf, zones, logs] = await Promise.all([
		uci('system', 'system'), call('luci', 'getTimezones'), call('log', 'read', { lines: 200, stream: false }).catch(() => ({ log: [] })),
	]);
	const sys = conf[0];
	const names = Object.keys(zones).sort();
	const log = h('pre', { tabindex: 0 }, logs.log.map(l => `${new Date(l.time).toLocaleTimeString()}  ${l.msg}`).join('\n'));
	main.replaceChildren(h('h1', {}, 'System'),
		form([
			field('Router name', 'hostname', sys.hostname, { required: true, pattern: '[A-Za-z0-9]([A-Za-z0-9\\-]*[A-Za-z0-9])?', maxlength: 63 }),
			choice('Time zone', 'zonename', sys.zonename?.replaceAll(' ', '_') || 'UTC', names.map(n => [n, n.replaceAll('_', ' ')])),
		], 'Save', async v => {
			await save([['set', { config: 'system', section: sys['.name'], values: { hostname: v.hostname, zonename: v.zonename, timezone: zones[v.zonename]?.tzstring || 'UTC' } }]]);
			$('#host').textContent = v.hostname;
			toast('Saved');
		}, { class: 'wide', style: 'margin-top:24px' }),
		h('h2', {}, 'Password'), passwordForm(() => { toast('Password changed'); go(); }),
		h('h2', {}, 'Maintenance'),
		h('p', { class: 'soft' }, 'Firmware updates, backups, extra packages and every other setting are in the advanced interface.'),
		h('div', { class: 'row' },
			h('a', { class: 'button', href: '/cgi-bin/luci/' }, 'Advanced settings'),
			h('button', { class: 'plain', onclick: () => ask('Restart the router?', 'The internet will be off for about a minute.', 'Restart', restart) }, 'Restart')),
		h('h2', {}, 'Log'), log);
	log.scrollTop = log.scrollHeight;
}

async function restart() {
	await call('system', 'reboot');
	stop();
	$('header').hidden = true;
	main.replaceChildren(h('div', { class: 'gate' }, h('div', {}, h('h1', {}, 'Restarting'), h('p', { class: 'soft' }, 'This page comes back by itself.'))));
	await sleep(15000);
	for (;;) {
		try { if ((await fetch('/ui/', { cache: 'no-store' })).ok) return location.reload(); } catch {}
		await sleep(3000);
	}
}

// ---- signing in and moving between pages

const PAGES = {
	'': ['Home', overview, 2000],
	devices: ['Devices', devicesPage, 10000],
	network: ['Internet', networkPage],
	proxy: ['Proxy', proxyPage],
	ports: ['Ports', portsPage],
	remote: ['Remote', remotePage, 3000],
	system: ['System', systemPage],
};
let run = 0;
const stop = () => run++;

async function login(password) {
	sid = NOBODY;
	const r = await call('session', 'login', { username: 'root', password, timeout: 3600 });
	sid = sessionStorage.sid = r.ubus_rpc_session;
}

function gate(...kids) {
	stop();
	$('header').hidden = true;
	if ($('#dialog').open) $('#dialog').close();
	main.replaceChildren(h('div', { class: 'gate' }, h('div', {}, ...kids)));
	main.querySelector('input')?.focus();
}

function signIn() {
	gate(h('h1', {}, 'Sign in to your router'), form([
		field('Password', 'password', '', { type: 'password', autocomplete: 'current-password' }),
	], 'Sign in', async v => {
		try { await login(v.password); } catch (e) { throw e.code === 6 ? new Error('That password isn’t right') : e; }
		start();
	}));
}

async function start() {
	$('#host').textContent = (await call('system', 'board')).hostname;
	$('header').hidden = false;
	go();
}

async function go() {
	const mine = ++run;
	const key = location.hash.slice(1) in PAGES ? location.hash.slice(1) : '';
	const [, page, every] = PAGES[key];
	$('nav').replaceChildren(...Object.entries(PAGES).map(([k, [name]]) => h('a', { href: '#' + k, 'aria-current': k === key ? 'page' : null }, name)));
	let refresh, failed = false;
	while (mine === run) {
		try {
			if (!refresh) refresh = await page();
			if (mine !== run || !refresh) return;
			if (!document.hidden) await refresh();
			if (failed) { toast('Connected again'); failed = false; }
		} catch (e) {
			if (mine !== run) return;
			if (e instanceof Denied) return signIn();
			if (!failed) toast(`Can’t reach the router: ${e.message}`);
			failed = true;
		}
		await sleep(every || 4000);
	}
}

$('#logout').onclick = async () => {
	await call('session', 'destroy', { ubus_rpc_session: sid }).catch(() => {});
	delete sessionStorage.sid;
	sid = NOBODY;
	signIn();
};
addEventListener('hashchange', () => { if (!$('header').hidden) go(); });

(async () => {
	if (sid !== NOBODY) try { return await start(); } catch {}
	// A fresh router accepts an empty password. Use that to spot the first run.
	try { await login(''); } catch { return signIn(); }
	gate(h('h1', {}, 'Set a password'), h('p', { class: 'soft' }, 'Anyone on your network can change this router until you do.'),
		passwordForm(start, h('button', { type: 'button', class: 'quiet', onclick: start }, 'Skip for now')));
})();
