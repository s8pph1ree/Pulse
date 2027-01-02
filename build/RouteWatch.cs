using System;
using System.Collections.Generic;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;

// Observe local route and address changes without contacting a server.
class RouteWatch {
    [UnmanagedFunctionPointer(CallingConvention.Winapi)]
    delegate void Changed(IntPtr context, IntPtr row, int kind);
    static readonly Changed handler = (context,row,kind) => Stop();
    [DllImport("iphlpapi.dll")]
    static extern uint NotifyRouteChange2(ushort family, Changed callback, IntPtr context,
        [MarshalAs(UnmanagedType.U1)] bool initial, out IntPtr handle);

    static void Stop() {
        Console.WriteLine("changed");
        Environment.Exit(2);
    }

    static int Main() {
        try {
            IntPtr handle;
            if (NotifyRouteChange2(0, handler, IntPtr.Zero, false, out handle) != 0) return 1;
            NetworkChange.NetworkAddressChanged += (sender,args) => Stop();
            Console.WriteLine("ready");
            Console.ReadLine(); // parent closing stdin also ends the watcher
            return 0;
        } catch { Console.WriteLine("uncertain"); return 1; }
    }
}
