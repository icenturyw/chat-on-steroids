/** Windows ships this COM type library with UIAutomationCore. Import it in memory
 * so the helper can use IUIAutomation2 without an SDK install or a second driver. */
export const WINDOWS_UIA_SOURCE = String.raw`
public sealed class CosUia : System.Runtime.InteropServices.ITypeLibImporterNotifySink {
  [DllImport("oleaut32.dll", CharSet=CharSet.Unicode, PreserveSig=false)]
  static extern void LoadTypeLibEx(string file, int registration,
    out System.Runtime.InteropServices.ComTypes.ITypeLib library);

  readonly System.Reflection.Assembly interfaces;
  readonly Dictionary<string, System.Reflection.MethodInfo> methods = new Dictionary<string, System.Reflection.MethodInfo>();
  readonly object automation;
  readonly object walker;

  public CosUia() {
    System.Runtime.InteropServices.ComTypes.ITypeLib library;
    LoadTypeLibEx(System.IO.Path.Combine(Environment.SystemDirectory, "UIAutomationCore.dll"), 2, out library); // REGKIND_NONE
    try {
      interfaces = new TypeLibConverter().ConvertTypeLibToAssembly(library, "CosWindowsUia.dll", 0, this, null, null, "CosWindowsUia", null);
    } finally { Marshal.ReleaseComObject(library); }
    automation = Activator.CreateInstance(interfaces.GetType("CosWindowsUia.CUIAutomation8Class", true));
    Call("2", automation, "set_AutoSetFocus", 0);
    if ((int)Call("2", automation, "get_AutoSetFocus") != 0)
      throw new InvalidOperationException("UIA_FAILED: automatic focus could not be disabled.");
    walker = Call("", automation, "get_ControlViewWalker");
  }
  public void ReportEvent(ImporterEventKind kind, int code, string message) { }
  public System.Reflection.Assembly ResolveRef(object library) {
    throw new InvalidOperationException("UIA_FAILED: unexpected external type library.");
  }
  // Dispatch only to the interface and members selected by the native helper.
  // A system RCW exposes IUnknown to PowerShell, so invoke the imported interface.
  public object Call(string iface, object target, string member, params object[] args) {
    string key = iface + "." + member;
    System.Reflection.MethodInfo method;
    if (!methods.TryGetValue(key, out method)) {
      method = interfaces.GetType("CosWindowsUia.IUIAutomation" + iface, true).GetMethod(member);
      if (method == null) throw new MissingMethodException(key);
      methods.Add(key, method);
    }
    try { return method.Invoke(target, args); }
    catch (System.Reflection.TargetInvocationException ex) { throw ex.InnerException ?? ex; }
  }
  public object Root() { return Call("", automation, "GetRootElement"); }
  public object Window(long id) { return Call("", automation, "ElementFromHandle", new IntPtr(id)); }
  public int[] RuntimeId(object element) { return (int[])Call("Element", element, "GetRuntimeId"); }
  public object First(object element) { return Call("TreeWalker", walker, "GetFirstChildElement", element); }
  public object Next(object element) { return Call("TreeWalker", walker, "GetNextSiblingElement", element); }
  public object Parent(object element) { return Call("TreeWalker", walker, "GetParentElement", element); }
  public object FirstCached(object element, object cache) { return Call("TreeWalker", walker, "GetFirstChildElementBuildCache", element, cache); }
  public object NextCached(object element, object cache) { return Call("TreeWalker", walker, "GetNextSiblingElementBuildCache", element, cache); }
  public object Cache(int[] properties) {
    object cache = Call("", automation, "CreateCacheRequest");
    foreach (int id in properties) Call("CacheRequest", cache, "AddProperty", id);
    return cache;
  }
  public object Cached(object element, int id) {
    object value = Call("Element", element, "GetCachedPropertyValueEx", id, 1);
    // UIA returns its reserved IUnknown sentinel for an unsupported property.
    return value != null && Marshal.IsComObject(value) ? null : value;
  }
  public string ClassName(object element) { return (string)Call("Element", element, "get_CurrentClassName"); }
  public bool Enabled(object element) { return (int)Call("Element", element, "get_CurrentIsEnabled") != 0; }
  public object Pattern(object element, int id) { return Call("Element", element, "GetCurrentPattern", id); }
  public void Scroll(object pattern, int horizontal, int vertical) {
    Type amount = interfaces.GetType("CosWindowsUia.ScrollAmount", true);
    Call("ScrollPattern", pattern, "Scroll", Enum.ToObject(amount, horizontal), Enum.ToObject(amount, vertical));
  }
}
`;
