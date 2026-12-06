import React, { useState, useEffect, useRef, useMemo } from 'react';
import { 
    Activity, RefreshCw, BarChart3, Globe, Zap, ArrowUpRight, 
    ArrowDownLeft, Network, ShieldCheck, Cpu, HardDrive
} from 'lucide-react';
import { 
    XAxis, YAxis, CartesianGrid, Tooltip, Legend, 
    ResponsiveContainer, AreaChart, Area, Cell
} from 'recharts';

const SnmpModule = ({ apiConfig, oltCreds }) => {
    const [interfaces, setInterfaces] = useState([]);
    const [selectedInterface, setSelectedInterface] = useState('');
    const [trafficData, setTrafficData] = useState([]);
    const [community, setCommunity] = useState('public');
    const [isMonitoring, setIsMonitoring] = useState(false);
    const [loading, setLoading] = useState(false);
    const [activeCategory, setActiveCategory] = useState('uplink'); // uplink | pon

    // Ref untuk interval agar bisa di-clear
    const intervalRef = useRef(null);
    // Ref untuk menyimpan nilai trafik sebelumnya (untuk hitung delta/speed)
    const prevTraffic = useRef({ in: 0, out: 0, time: 0 });

    // Kategorisasi interface berdasarkan nama
    const categories = useMemo(() => {
        const uplink = interfaces.filter(i => i.name.includes('gei') || i.name.includes('xgei') || i.name.includes('smartgroup'));
        const pon = interfaces.filter(i => i.name.includes('gpon-olt'));
        return { uplink, pon };
    }, [interfaces]);

    // 1. Ambil Daftar Interface
    const scanInterfaces = async () => {
        setLoading(true);
        const backendUrl = apiConfig.url.replace(/\/$/, "");
        try {
            const res = await fetch(`${backendUrl}/snmp/interfaces`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ip: oltCreds.ip, community })
            });
            const json = await res.json();
            if (json.success) {
                setInterfaces(json.data);
                if (json.data.length > 0) {
                    const firstUplink = json.data.find(i => {
                        const n = i.name.toLowerCase();
                        return n.includes('gei') || n.includes('xgei') || n.includes('smartgroup');
                    });
                    setSelectedInterface(firstUplink ? firstUplink.index : json.data[0].index);
                }
            } else {
                alert("Gagal Scan SNMP: " + json.error);
            }
        } catch (e) { alert("Error: " + e.message); }
        finally { setLoading(false); }
    };

    // 2. Fungsi Ambil Data Trafik
    const fetchTraffic = async () => {
        const backendUrl = apiConfig.url.replace(/\/$/, "");
        try {
            const res = await fetch(`${backendUrl}/snmp/traffic`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ip: oltCreds.ip, community, index: selectedInterface })
            });
            const json = await res.json();
            if (json.success) {
                const now = Date.now();
                // Ensure we use BigInt for 64-bit counters to avoid precision loss
                const currentIn = BigInt(json.in);
                const currentOut = BigInt(json.out);

                let speedIn = 0;
                let speedOut = 0;

                if (prevTraffic.current.time !== 0) {
                    const timeDiff = (now - prevTraffic.current.time) / 1000; // detik
                    let diffIn = Number(currentIn - BigInt(prevTraffic.current.in));
                    let diffOut = Number(currentOut - BigInt(prevTraffic.current.out));
                    
                    if (diffIn < 0) diffIn = Number(currentIn); 
                    if (diffOut < 0) diffOut = Number(currentOut);

                    speedIn = (diffIn * 8) / timeDiff / 1000 / 1000; // Mbps
                    speedOut = (diffOut * 8) / timeDiff / 1000 / 1000; // Mbps
                }

                prevTraffic.current = { in: currentIn.toString(), out: currentOut.toString(), time: now };

                setTrafficData(prev => {
                    const newData = [...prev, {
                        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
                        Download: parseFloat(speedIn.toFixed(2)),
                        Upload: parseFloat(speedOut.toFixed(2))
                    }];
                    if (newData.length > 30) newData.shift();
                    return newData;
                });
            }
        } catch (e) { console.error("SNMP Polling Error", e); }
    };

    const toggleMonitoring = () => {
        if (isMonitoring) {
            clearInterval(intervalRef.current);
            setIsMonitoring(false);
            prevTraffic.current = { in: "0", out: "0", time: 0 };
        } else {
            setTrafficData([]);
            prevTraffic.current = { in: "0", out: "0", time: 0 };
            setIsMonitoring(true);
            intervalRef.current = setInterval(fetchTraffic, 2500);
        }
    };

    useEffect(() => {
        return () => clearInterval(intervalRef.current);
    }, []);

    const activeInterfaceName = useMemo(() => {
        return interfaces.find(i => i.index === selectedInterface)?.name || 'None';
    }, [selectedInterface, interfaces]);

    return (
        <div className="space-y-6 animate-fadeIn pb-10">
            {/* --- HEADER CONTROLS --- */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                <div className="lg:col-span-4 bg-white p-8 rounded-[32px] shadow-sm border border-slate-100 flex flex-col justify-between">
                    <div>
                        <h3 className="text-xl font-black text-slate-800 flex items-center mb-6 tracking-tight">
                            <Activity className="w-6 h-6 mr-3 text-indigo-600"/> Traffic Monitoring
                        </h3>
                        <div className="space-y-4">
                            <div>
                                <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest block mb-2">SNMP Community</label>
                                <div className="flex gap-2">
                                    <input 
                                        value={community} 
                                        onChange={e=>setCommunity(e.target.value)} 
                                        className="flex-1 p-3 bg-slate-50 border border-slate-100 rounded-2xl text-sm font-bold text-slate-700 focus:ring-2 focus:ring-indigo-500 outline-none" 
                                        placeholder="public"
                                    />
                                    <button 
                                        onClick={scanInterfaces} 
                                        disabled={loading} 
                                        className="p-3 bg-indigo-50 text-indigo-600 rounded-2xl hover:bg-indigo-600 hover:text-white transition-all shadow-sm flex items-center justify-center min-w-[50px]"
                                    >
                                        {loading ? <RefreshCw className="w-5 h-5 animate-spin"/> : <Globe className="w-5 h-5"/>}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>

                <div className="lg:col-span-8 bg-gradient-to-br from-slate-900 to-indigo-950 p-8 rounded-[32px] text-white shadow-xl relative overflow-hidden group">
                    <div className="relative z-10 flex flex-col h-full justify-between">
                        <div className="flex justify-between items-start">
                            <div>
                                <div className="text-[10px] font-black uppercase tracking-[0.3em] text-indigo-300/60 mb-1">Active Polling</div>
                                <h2 className="text-3xl font-black tracking-tighter">
                                    {isMonitoring ? "LIVE" : "STOPPED"} <span className="text-indigo-400/50">DATA FLOW</span>
                                </h2>
                            </div>
                            <button 
                                onClick={toggleMonitoring} 
                                disabled={!selectedInterface}
                                className={`px-8 py-3 rounded-2xl font-black text-sm uppercase tracking-widest transition-all shadow-lg active:scale-95 ${
                                    isMonitoring 
                                    ? 'bg-rose-500 hover:bg-rose-600 shadow-rose-500/20' 
                                    : 'bg-indigo-500 hover:bg-indigo-600 shadow-indigo-500/20 disabled:opacity-30 disabled:cursor-not-allowed'
                                }`}
                            >
                                {isMonitoring ? "Terminate Session" : "Establish Link"}
                            </button>
                        </div>
                        <div className="mt-8 grid grid-cols-2 gap-8 border-t border-white/10 pt-6">
                            <div>
                                <div className="text-[10px] font-bold text-indigo-300/40 uppercase mb-2">Current Downlink</div>
                                <div className="text-2xl font-black text-emerald-400 font-mono">
                                    {trafficData.length > 0 ? trafficData[trafficData.length - 1].Download : '0.00'} <span className="text-xs">Mbps</span>
                                </div>
                            </div>
                            <div>
                                <div className="text-[10px] font-bold text-indigo-300/40 uppercase mb-2">Current Uplink</div>
                                <div className="text-2xl font-black text-indigo-400 font-mono">
                                    {trafficData.length > 0 ? trafficData[trafficData.length - 1].Upload : '0.00'} <span className="text-xs">Mbps</span>
                                </div>
                            </div>
                        </div>
                    </div>
                    <div className="absolute right-[-20px] top-[-20px] opacity-10 group-hover:scale-110 group-hover:-rotate-6 transition-all duration-700">
                        <BarChart3 className="w-64 h-64"/>
                    </div>
                </div>
            </div>

            {/* --- SELECTION & CHART GRID --- */}
            {interfaces.length > 0 && (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                    {/* Category Tabs */}
                    <div className="lg:col-span-4 space-y-4">
                        <div className="flex bg-white p-1.5 rounded-2xl border border-slate-100 shadow-sm">
                            <button 
                                onClick={() => setActiveCategory('uplink')}
                                className={`flex-1 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${activeCategory === 'uplink' ? 'bg-indigo-600 text-white shadow-md' : 'text-slate-400 hover:text-slate-600'}`}
                            >Uplink Slots</button>
                            <button 
                                onClick={() => setActiveCategory('pon')}
                                className={`flex-1 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${activeCategory === 'pon' ? 'bg-indigo-600 text-white shadow-md' : 'text-slate-400 hover:text-slate-600'}`}
                            >PON OLT Ports</button>
                        </div>

                        <div className="max-h-[500px] overflow-y-auto pr-2 custom-scrollbar space-y-2">
                            {categories[activeCategory].map(iface => (
                                <div 
                                    key={iface.index}
                                    onClick={() => {
                                        if (isMonitoring) toggleMonitoring();
                                        setSelectedInterface(iface.index);
                                    }}
                                    className={`p-4 rounded-2xl border cursor-pointer transition-all group ${
                                        selectedInterface === iface.index 
                                        ? 'bg-white border-indigo-600 shadow-md ring-1 ring-indigo-600' 
                                        : 'bg-white border-slate-100 hover:border-indigo-300 shadow-sm'
                                    }`}
                                >
                                    <div className="flex items-center justify-between">
                                        <div className="flex items-center gap-3">
                                            <div className={`p-2 rounded-xl border ${selectedInterface === iface.index ? 'bg-indigo-100 border-indigo-200 text-indigo-600' : 'bg-slate-50 border-slate-200 text-slate-400'} group-hover:bg-indigo-600 group-hover:text-white transition-all`}>
                                                {iface.name.includes('gpon') ? <Zap className="w-4 h-4"/> : <Network className="w-4 h-4"/>}
                                            </div>
                                            <div>
                                                <div className="text-sm font-black text-slate-800 tracking-tight uppercase">{iface.name}</div>
                                                <div className="text-[10px] font-bold text-slate-400">IfIndex: {iface.index}</div>
                                            </div>
                                        </div>
                                        {selectedInterface === iface.index && <div className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse"></div>}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Performance Chart */}
                    <div className="lg:col-span-8 bg-white p-8 rounded-[40px] border border-slate-100 shadow-sm min-h-[500px] flex flex-col">
                        <div className="flex items-center justify-between mb-8">
                            <div>
                                <h3 className="text-xl font-black text-slate-800 tracking-tight">Data Stream: {activeInterfaceName}</h3>
                                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-widest mt-1">Real-time Bandwidth Analytics (Mbps)</p>
                            </div>
                            <div className="px-4 py-1.5 bg-emerald-50 text-emerald-600 rounded-full text-[10px] font-black uppercase tracking-widest border border-emerald-100 animate-pulse">
                                SNMP 64-Bit Linked
                            </div>
                        </div>

                        <div className="flex-1 w-full min-h-[350px]">
                            {trafficData.length > 0 ? (
                                <ResponsiveContainer width="100%" height="100%">
                                    <AreaChart data={trafficData}>
                                        <defs>
                                            <linearGradient id="colorDown" x1="0" y1="0" x2="0" y2="1">
                                                <stop offset="5%" stopColor="#10b981" stopOpacity={0.2}/>
                                                <stop offset="95%" stopColor="#10b981" stopOpacity={0}/>
                                            </linearGradient>
                                            <linearGradient id="colorUp" x1="0" y1="0" x2="0" y2="1">
                                                <stop offset="5%" stopColor="#6366f1" stopOpacity={0.2}/>
                                                <stop offset="95%" stopColor="#6366f1" stopOpacity={0}/>
                                            </linearGradient>
                                        </defs>
                                        <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                                        <XAxis 
                                            dataKey="time" 
                                            axisLine={false} 
                                            tickLine={false} 
                                            tick={{fill: '#94a3b8', fontSize: 10, fontWeight: 700}}
                                            dy={10}
                                        />
                                        <YAxis 
                                            axisLine={false} 
                                            tickLine={false} 
                                            tick={{fill: '#94a3b8', fontSize: 10, fontWeight: 700}}
                                        />
                                        <Tooltip 
                                            contentStyle={{ borderRadius: '16px', border: 'none', boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.1)', fontWeight: 'bold' }}
                                        />
                                        <Legend verticalAlign="top" height={36}/>
                                        <Area 
                                            type="monotone" 
                                            dataKey="Download" 
                                            stroke="#10b981" 
                                            strokeWidth={3}
                                            fillOpacity={1} 
                                            fill="url(#colorDown)" 
                                            name="Uplink Traffic (In)"
                                        />
                                        <Area 
                                            type="monotone" 
                                            dataKey="Upload" 
                                            stroke="#6366f1" 
                                            strokeWidth={3}
                                            fillOpacity={1} 
                                            fill="url(#colorUp)" 
                                            name="Downlink Traffic (Out)"
                                        />
                                    </AreaChart>
                                </ResponsiveContainer>
                            ) : (
                                <div className="h-full flex flex-col items-center justify-center opacity-30 text-slate-500">
                                    <Globe className="w-16 h-16 mb-4 animate-bounce"/>
                                    <p className="text-sm font-black uppercase tracking-widest">Awaiting Link Establishment...</p>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default SnmpModule;