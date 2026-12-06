import React, { useMemo } from 'react';
import { 
    Activity, Search, Zap, Layers, CheckCircle, TrendingUp, 
    ArrowUpRight, Users, ShieldCheck, Cpu
} from 'lucide-react';
import { 
    AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
    PieChart, Pie, Cell, LineChart, Line
} from 'recharts';

const COLORS = ['#6366f1', '#818cf8', '#a5b4fc', '#c7d2fe', '#e0e7ff'];

const Dashboard = ({ user, onNavigate, provisioningHistory = [] }) => {
    
    // Process data for Line Chart (Provisioning Trend)
    const chartData = useMemo(() => {
        const last7Days = {};
        // Mock some data if history is empty for better visualization
        if (provisioningHistory.length === 0) {
            return [
                { name: 'Mon', count: 4 },
                { name: 'Tue', count: 7 },
                { name: 'Wed', count: 5 },
                { name: 'Thu', count: 12 },
                { name: 'Fri', count: 9 },
                { name: 'Sat', count: 15 },
                { name: 'Sun', count: 10 },
            ];
        }

        provisioningHistory.forEach(item => {
            const date = new Date(item.id || Date.now()).toLocaleDateString('id-ID', { weekday: 'short' });
            last7Days[date] = (last7Days[date] || 0) + 1;
        });

        return Object.keys(last7Days).map(key => ({ name: key, count: last7Days[key] }));
    }, [provisioningHistory]);

    // Process data for Pie Chart (ONU Types Distribution)
    const pieData = useMemo(() => {
        if (provisioningHistory.length === 0) {
            return [
                { name: 'ZTE-F609', value: 40 },
                { name: 'ZTE-F660', value: 30 },
                { name: 'Fiberhome', value: 20 },
                { name: 'Other', value: 10 },
            ];
        }
        const counts = {};
        provisioningHistory.forEach(item => {
            const type = item.onuType || 'Generic';
            counts[type] = (counts[type] || 0) + 1;
        });
        return Object.keys(counts).map(key => ({ name: key, value: counts[key] }));
    }, [provisioningHistory]);

    return (
        <div className="space-y-8 animate-fadeIn pb-10">
            {/* --- HEADER STATS --- */}
            <div className="grid grid-cols-1 md:grid-cols-4 gap-6">
                {/* Main Card */}
                <div className="md:col-span-2 bg-gradient-to-br from-indigo-600 to-violet-700 p-8 rounded-[40px] text-white shadow-2xl shadow-indigo-500/30 relative overflow-hidden group">
                    <div className="relative z-10 flex flex-col h-full justify-between">
                        <div>
                            <div className="flex items-center gap-2 mb-3">
                                <ShieldCheck className="w-5 h-5 text-indigo-200 fill-indigo-200/20"/>
                                <span className="text-xs font-black uppercase tracking-[0.2em] text-indigo-100">Network Authority</span>
                            </div>
                            <h2 className="text-4xl font-black tracking-tight mb-1">
                                {provisioningHistory.length} <span className="text-lg font-bold opacity-60">ONUs</span>
                            </h2>
                            <p className="text-xs font-bold text-indigo-200 opacity-80">Total provisioned since system startup</p>
                        </div>
                        <div className="mt-8 flex items-center gap-4">
                            <div className="bg-white/20 backdrop-blur-md px-4 py-2 rounded-2xl flex items-center gap-2">
                                <TrendingUp className="w-4 h-4 text-emerald-400"/>
                                <span className="text-sm font-bold">+12% <span className="font-normal opacity-60 ml-1">growth</span></span>
                            </div>
                            <div className="text-xs font-bold text-indigo-100/60">Updated just now</div>
                        </div>
                    </div>
                    <div className="absolute right-[-20px] bottom-[-20px] opacity-10 group-hover:scale-110 group-hover:rotate-12 transition-all duration-700">
                        <Layers className="w-64 h-64"/>
                    </div>
                </div>

                {/* Sub Stats */}
                <div className="bg-white p-6 rounded-[32px] border border-slate-100 shadow-sm flex flex-col justify-between group hover:border-indigo-200 transition-all">
                    <div className="w-12 h-12 bg-emerald-100 rounded-2xl flex items-center justify-center text-emerald-600 mb-4 group-hover:bg-emerald-600 group-hover:text-white transition-all">
                        <Activity className="w-6 h-6"/>
                    </div>
                    <div>
                        <div className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">System Health</div>
                        <div className="text-2xl font-black text-slate-800">99.9%</div>
                        <div className="text-[10px] text-emerald-500 font-bold flex items-center mt-1">
                            <ArrowUpRight className="w-3 h-3 mr-1"/> Optimal Performance
                        </div>
                    </div>
                </div>

                <div className="bg-white p-6 rounded-[32px] border border-slate-100 shadow-sm flex flex-col justify-between group hover:border-violet-200 transition-all">
                    <div className="w-12 h-12 bg-violet-100 rounded-2xl flex items-center justify-center text-violet-600 mb-4 group-hover:bg-violet-600 group-hover:text-white transition-all">
                        <Layers className="w-6 h-6"/>
                    </div>
                    <div>
                        <div className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-1">Active OLTs</div>
                        <div className="text-2xl font-black text-slate-800">01 <span className="text-xs font-bold text-slate-300 ml-1">Nodes</span></div>
                        <div className="text-[10px] text-indigo-400 font-bold flex items-center mt-1">
                            Connected via Telnet
                        </div>
                    </div>
                </div>
            </div>

            {/* --- ANALYTICS SECTION --- */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                {/* Line Chart: Provisioning Flow */}
                <div className="lg:col-span-8 bg-white p-8 rounded-[40px] border border-slate-100 shadow-sm">
                    <div className="flex items-center justify-between mb-8">
                        <div>
                            <h3 className="text-lg font-black text-slate-800 tracking-tight">Provisioning Analytics</h3>
                            <p className="text-xs text-slate-400 font-bold uppercase tracking-widest mt-1">Daily ONU Registration Trend</p>
                        </div>
                        <div className="flex gap-2">
                            <div className="flex items-center gap-2 px-3 py-1 bg-indigo-50 text-indigo-600 rounded-lg text-[10px] font-black">
                                <div className="w-1.5 h-1.5 rounded-full bg-indigo-600"></div> CURRENT WEEK
                            </div>
                        </div>
                    </div>
                    
                    <div className="h-[300px] w-full mt-4">
                        <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={chartData}>
                                <defs>
                                    <linearGradient id="colorCount" x1="0" y1="0" x2="0" y2="1">
                                        <stop offset="5%" stopColor="#6366f1" stopOpacity={0.1}/>
                                        <stop offset="95%" stopColor="#6366f1" stopOpacity={0}/>
                                    </linearGradient>
                                </defs>
                                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#f1f5f9" />
                                <XAxis 
                                    dataKey="name" 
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
                                <Area 
                                    type="monotone" 
                                    dataKey="count" 
                                    stroke="#6366f1" 
                                    strokeWidth={4}
                                    fillOpacity={1} 
                                    fill="url(#colorCount)" 
                                />
                            </AreaChart>
                        </ResponsiveContainer>
                    </div>
                </div>

                {/* Pie Chart: Distribution */}
                <div className="lg:col-span-4 bg-white p-8 rounded-[40px] border border-slate-100 shadow-sm flex flex-col h-full">
                    <h3 className="text-lg font-black text-slate-800 tracking-tight">Devices</h3>
                    <p className="text-xs text-slate-400 font-bold uppercase tracking-widest mt-1 mb-6">ONU Type Distribution</p>
                    
                    <div className="flex-1 flex flex-col items-center justify-center min-h-[250px]">
                        <ResponsiveContainer width="100%" height={220}>
                            <PieChart>
                                <Pie
                                    data={pieData}
                                    cx="50%"
                                    cy="50%"
                                    innerRadius={60}
                                    outerRadius={80}
                                    paddingAngle={5}
                                    dataKey="value"
                                >
                                    {pieData.map((entry, index) => (
                                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} cornerRadius={10}/>
                                    ))}
                                </Pie>
                                <Tooltip />
                            </PieChart>
                        </ResponsiveContainer>
                        
                        <div className="mt-4 w-full space-y-2">
                            {pieData.map((d, i) => (
                                <div key={i} className="flex items-center justify-between">
                                    <div className="flex items-center gap-2">
                                        <div className="w-2 h-2 rounded-full" style={{ backgroundColor: COLORS[i % COLORS.length] }}></div>
                                        <span className="text-xs font-bold text-slate-500">{d.name}</span>
                                    </div>
                                    <span className="text-xs font-black text-slate-800">{d.value}</span>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            </div>

            {/* --- QUICK ACTIONS --- */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <div onClick={()=>onNavigate('monitor')} className="bg-slate-900 p-8 rounded-[40px] text-white shadow-xl hover:bg-black transition-all cursor-pointer group flex items-center justify-between">
                    <div className="flex items-center gap-6">
                        <div className="w-16 h-16 bg-white/10 rounded-3xl flex items-center justify-center text-white border border-white/10 group-hover:bg-indigo-600 transition-all">
                            <Search className="w-8 h-8"/>
                        </div>
                        <div>
                            <h3 className="text-xl font-black tracking-tight">Scan New ONU</h3>
                            <p className="text-sm text-slate-400 font-medium mt-1">Auto-detect unregistered devices</p>
                        </div>
                    </div>
                    <ArrowUpRight className="w-8 h-8 text-slate-600 group-hover:text-white transition-all"/>
                </div>

                <div onClick={()=>onNavigate('provisioning')} className="bg-white p-8 rounded-[40px] border border-slate-100 shadow-sm hover:border-emerald-200 transition-all cursor-pointer group flex items-center justify-between">
                    <div className="flex items-center gap-6">
                        <div className="w-16 h-16 bg-emerald-100 rounded-3xl flex items-center justify-center text-emerald-600 group-hover:bg-emerald-600 group-hover:text-white transition-all">
                            <Zap className="w-8 h-8"/>
                        </div>
                        <div>
                            <h3 className="text-xl font-black text-slate-800 tracking-tight">Manual Provision</h3>
                            <p className="text-sm text-slate-400 font-medium mt-1">Direct configuration via CLI</p>
                        </div>
                    </div>
                    <ArrowUpRight className="w-8 h-8 text-slate-300 group-hover:text-emerald-500 transition-all"/>
                </div>
            </div>
        </div>
    );
};

export default Dashboard;
