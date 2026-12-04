local function fib(n) if n<2 then return n end return fib(n-1)+fib(n-2) end
local t=os.clock() local r=fib(32) print("luafib32", r, math.floor((os.clock()-t)*1000000))
t=os.clock() local s=0 local tb={} for i=1,250000 do tb[i]=i*3%1000 end for i=1,#tb do s=s+tb[i] end print("luatab250k", s, math.floor((os.clock()-t)*1000000))
t=os.clock() local parts={} for i=1,100000 do parts[#parts+1]=tostring(i) end local str=table.concat(parts,",") print("luastr100k", #str, math.floor((os.clock()-t)*1000000))
