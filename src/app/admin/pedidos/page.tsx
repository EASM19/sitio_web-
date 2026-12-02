"use client";

import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged, signOut, User } from "firebase/auth";
import {
  collection, query, orderBy, onSnapshot, doc, getDoc, updateDoc, addDoc, serverTimestamp, increment,
} from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import type { Pedido, EstadoPedido, Mensaje } from "@/types";
import { sonarAlerta } from "@/lib/sound";
import { pedirPermisoNotificaciones, notificar } from "@/lib/notif";
import { suscribirsePush, obtenerSuscripciones, enviarNotificacionPush } from "@/lib/push";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useSesionActiva } from "@/hooks/useSesionActiva";
import { esPedidoValido } from "@/lib/pedidos";
import { avisoEstado, siguienteEstadoAdmin } from "@/lib/avisos";
import { consultarRol, consultarRolEn } from "@/lib/roles";
import { useRestauranteActual, fijarRestaurante } from "@/hooks/useRestauranteActual";
import { escucharRestaurantes, type RegistroRestaurante } from "@/lib/restaurantes";

const ESTADOS: EstadoPedido[] = ["RECIBIDO", "PREPARANDO", "LISTO", "EN_CAMINO", "ENTREGADO"];

const ESTADO_COLORS: Record<EstadoPedido, string> = {
  RECIBIDO: "bg-blue-50 border-blue-200",
  PREPARANDO: "bg-yellow-50 border-yellow-200",
  LISTO: "bg-green-50 border-green-200",
  EN_CAMINO: "bg-purple-50 border-purple-200",
  ENTREGADO: "bg-gray-50 border-gray-200",
};

const ESTADO_TEXT_COLORS: Record<EstadoPedido, string> = {
  RECIBIDO: "text-blue-700",
  PREPARANDO: "text-yellow-700",
  LISTO: "text-green-700",
  EN_CAMINO: "text-purple-700",
  ENTREGADO: "text-gray-700",
};

const ESTADO_BG: Record<EstadoPedido, string> = {
  RECIBIDO: "bg-blue-500",
  PREPARANDO: "bg-yellow-500",
  LISTO: "bg-green-500",
  EN_CAMINO: "bg-purple-500",
  ENTREGADO: "bg-gray-500",
};

const inicioSemana = (d: Date) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - x.getDay());
  return x;
};

const etiquetaSemana = (inicio: Date) => {
  const fin = new Date(inicio);
  fin.setDate(fin.getDate() + 6);
  const mismo =
    inicio.getMonth() === fin.getMonth() && inicio.getFullYear() === fin.getFullYear();
  if (mismo) {
    return `Del ${inicio.getDate()} al ${fin.getDate()} de ${fin.toLocaleDateString("es-MX", {
      month: "long",
      year: "numeric",
    })}`;
  }
  const f = (dt: Date) =>
    dt.toLocaleDateString("es-MX", { day: "numeric", month: "short", year: "2-digit" });
  return `Del ${f(inicio)} al ${f(fin)}`;
};

export default function PedidosPage() {
  const [user, setUser] = useState<User | null>(null);
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [loading, setLoading] = useState(true);
  const [chatPedido, setChatPedido] = useState<Pedido | null>(null);
  const [mensajes, setMensajes] = useState<Mensaje[]>([]);
  const [textoMsg, setTextoMsg] = useState("");
  const [enviandoMsg, setEnviandoMsg] = useState(false);
  const idsConocidos = useRef<Set<string> | null>(null);
  const msgsPrevios = useRef<Map<string, string>>(new Map());
  const pendienteChatId = useRef<string | null>(null);
  const [avisos, setAvisos] = useState<
    { id: string; titulo: string; cuerpo: string; hora: Date; leido: boolean }[]
  >([]);
  const [bellAbierto, setBellAbierto] = useState(false);
  const [historialAbierto, setHistorialAbierto] = useState(false);
  const [semanaSel, setSemanaSel] = useState<number | null>(null);
  const [fechasAbiertas, setFechasAbiertas] = useState<Set<string>>(new Set());
  const [esSuperadmin, setEsSuperadmin] = useState(false);
  const [restaurantes, setRestaurantes] = useState<RegistroRestaurante[]>([]);
  const [nombreRest, setNombreRest] = useState("");
  const router = useRouter();
  useSesionActiva(user);

  const { rid, listo } = useRestauranteActual();

  useEffect(() => {
    if (!esSuperadmin) return;
    return escucharRestaurantes(setRestaurantes);
  }, [esSuperadmin]);

  useEffect(() => {
    let vigente = true;
    getDoc(doc(db, "restaurantes", rid))
      .then((s) => {
        if (!vigente) return;
        setNombreRest(s.exists() ? String(s.data().nombre || rid) : rid);
      })
      .catch(() => {
        if (vigente) setNombreRest(rid);
      });
    return () => {
      vigente = false;
    };
  }, [rid]);

  useEffect(() => {
    if (!listo) return;
    const unsub = onAuthStateChanged(auth, (u) => {
      if (!u) {
        router.push("/admin/login");
        return;
      }
      setUser(u);
      Promise.all([consultarRol(u.uid), consultarRolEn(rid, u.uid)]).then(
        ([r1, enRid]) => {
          if (r1.estado !== "ok" || enRid.estado !== "ok") return;
          const superadmin =
            r1.usuario?.rol === "superadmin" && r1.usuario.activo !== false;
          const duenoAqui =
            enRid.usuario?.rol === "dueno" && enRid.usuario.activo !== false;
          const repartidorAqui =
            enRid.usuario?.rol === "repartidor" && enRid.usuario.activo !== false;
          if (repartidorAqui) {
            router.push("/repartidor");
            return;
          }
          setEsSuperadmin(superadmin);
          if (!superadmin && !duenoAqui) {
            router.push("/admin/login");
          }
        }
      );
    });

    return () => unsub();
  }, [router, listo, rid]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const chat = params.get("chat");
    if (chat) pendienteChatId.current = chat;
  }, []);

  const agregarAviso = (titulo: string, cuerpo: string) => {
    setAvisos((prev) =>
      [{ id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, titulo, cuerpo, hora: new Date(), leido: false }, ...prev].slice(0, 50)
    );
  };

  useEffect(() => {
    if (!user || !listo) return;

    pedirPermisoNotificaciones();
    suscribirsePush("admin", user.uid, rid);

    const q = query(
      collection(db, "restaurantes", rid, "pedidos"),
      orderBy("fechaCreacion", "asc")
    );

    const unsub = onSnapshot(q, (snapshot) => {
      const pedidosData = snapshot.docs
        .map((d) => ({
          id: d.id,
          ...d.data(),
          fechaCreacion: d.data().fechaCreacion?.toDate() || new Date(),
        }))
        .filter((p) => esPedidoValido((p as { numeroPedido?: number }).numeroPedido)) as Pedido[];

      const ids = new Set(pedidosData.map((p) => p.id));
      if (idsConocidos.current === null) {
        idsConocidos.current = ids;
        pedidosData.forEach((p) => {
          if (p.ultimoMensaje) {
            msgsPrevios.current.set(p.id, p.ultimoMensaje.id);
          }
        });
      } else {
        for (const p of pedidosData) {
          if (!idsConocidos.current.has(p.id)) {
            sonarAlerta();
            const resumen = `${p.detalles.map((d) => `${d.cantidad}x ${d.nombre}`).join(", ")} — $${p.total.toFixed(2)}`;
            notificar(`🔔 Nuevo pedido #${p.numeroPedido}`, resumen, "/admin/pedidos");
            agregarAviso(`Nuevo pedido #${p.numeroPedido}`, resumen);
            idsConocidos.current.add(p.id);
          }

          if (p.ultimoMensaje && p.ultimoMensaje.emisor === "cliente") {
            const previo = msgsPrevios.current.get(p.id);
            if (previo !== undefined && previo !== p.ultimoMensaje.id) {
              sonarAlerta();
              const texto = p.ultimoMensaje.texto.slice(0, 120);
              notificar(
                `💬 Mensaje del cliente (Pedido #${p.numeroPedido})`,
                texto,
                `/admin/pedidos?chat=${p.id}`
              );
              agregarAviso(`Chat · Pedido #${p.numeroPedido}`, texto);
            }
            msgsPrevios.current.set(p.id, p.ultimoMensaje.id);
          }
        }
      }

      if (pendienteChatId.current) {
        const obj = pedidosData.find((p) => p.id === pendienteChatId.current);
        if (obj) {
          pendienteChatId.current = null;
          setMensajes([]);
          setChatPedido(obj);
        }
      }

      setPedidos(pedidosData);
      setLoading(false);
    });

    return () => unsub();
  }, [user, listo, rid]);

  useEffect(() => {
    if (!chatPedido || !listo) return;
    if ((chatPedido.chatNoLeidoAdmin || 0) > 0) {
      updateDoc(doc(db, "restaurantes", rid, "pedidos", chatPedido.id), {
        chatNoLeidoAdmin: 0,
      });
    }
    const q = query(
      collection(db, "restaurantes", rid, "pedidos", chatPedido.id, "mensajes"),
      orderBy("fechaCreacion", "asc")
    );
    const unsub = onSnapshot(q, (snap) => {
      setMensajes(
        snap.docs.map((m) => ({
          id: m.id,
          ...m.data(),
          fechaCreacion: m.data().fechaCreacion?.toDate() || null,
        })) as Mensaje[]
      );
    });
    return () => unsub();
  }, [chatPedido, listo, rid]);

  const enviarMensaje = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!textoMsg.trim() || !chatPedido || enviandoMsg) return;
    setEnviandoMsg(true);
    try {
      const texto = textoMsg.trim();
      const msgRef = await addDoc(
        collection(db, "restaurantes", rid, "pedidos", chatPedido.id, "mensajes"),
        {
          emisor: "admin",
          nombre: user?.displayName || user?.email || "Restaurante",
          texto,
          fechaCreacion: serverTimestamp(),
        }
      );
      await updateDoc(doc(db, "restaurantes", rid, "pedidos", chatPedido.id), {
        chatNoLeidoCliente: increment(1),
        ultimoMensaje: { id: msgRef.id, emisor: "admin", texto },
      });
      setTextoMsg("");
      if (chatPedido.uid) {
        const cuerpo = textoMsg.trim().slice(0, 120);
        obtenerSuscripciones({ uid: chatPedido.uid }, rid).then((subs) =>
          enviarNotificacionPush(
            `💬 Mensaje del restaurante (Pedido #${chatPedido.numeroPedido})`,
            cuerpo,
            `/pedido?chat=${chatPedido.id}&r=${rid}`,
            subs
          )
        );
      }
    } catch (err) {
      console.error(err);
    } finally {
      setEnviandoMsg(false);
    }
  };

  const cambiarEstado = async (pedido: Pedido, nuevoEstado: EstadoPedido) => {
    const pedidoRef = doc(db, "restaurantes", rid, "pedidos", pedido.id);
    await updateDoc(pedidoRef, { estado: nuevoEstado });
    if (pedido.uid) {
      obtenerSuscripciones({ uid: pedido.uid }, rid).then((subs) =>
        enviarNotificacionPush(
          `Pedido #${pedido.numeroPedido}`,
          avisoEstado(nuevoEstado, pedido.tipo),
          `/pedido?pedido=${pedido.id}&r=${rid}`,
          subs
        )
      );
    }
    if (nuevoEstado === "PREPARANDO" && pedido.tipo === "DOMICILIO") {
      obtenerSuscripciones({ tipo: "repartidor" }, rid).then((subs) =>
        enviarNotificacionPush(
          `🛵 Domicilio en preparación #${pedido.numeroPedido}`,
          "Ya puedes aceptarlo desde el panel de repartidor",
          "/repartidor",
          subs
        )
      );
    }
  };

  const handleLogout = async () => {
    await signOut(auth);
    router.push("/admin/login");
  };

  if (!user || !listo) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f6efdc]">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-amber-600"></div>
      </div>
    );
  }

  const inicioActual = inicioSemana(new Date()).getTime();
  const entregadosSemana = pedidos.filter(
    (p) => p.estado === "ENTREGADO" && p.fechaCreacion.getTime() >= inicioActual
  );
  const entregadosPrevios = pedidos.filter(
    (p) => p.estado === "ENTREGADO" && p.fechaCreacion.getTime() < inicioActual
  );
  const semanasPrevias: [number, Pedido[]][] = Array.from(
    entregadosPrevios.reduce((m, p) => {
      const k = inicioSemana(p.fechaCreacion).getTime();
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(p);
      return m;
    }, new Map<number, Pedido[]>()).entries()
  ).sort((a, b) => b[0] - a[0]);

  return (
    <div className="min-h-screen bg-[#f6efdc]">
      <header className="bg-white/80 backdrop-blur border-b border-gray-200 sticky top-0 z-10">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-6">
            <Link href="/admin/pedidos" className="text-amber-800 font-bold text-lg">Pedidos</Link>
            <Link href="/admin/productos" className="text-gray-500 hover:text-gray-700 font-medium">Productos</Link>
            <Link href="/admin/categorias" className="text-gray-500 hover:text-gray-700 font-medium">Categorías</Link>
            <Link href="/admin/ventas" className="text-gray-500 hover:text-gray-700 font-medium">Ventas</Link>
            <Link href="/admin/mesas" className="text-gray-500 hover:text-gray-700 font-medium">QR</Link>
            <Link href="/admin/ajustes" className="text-gray-500 hover:text-gray-700 font-medium">⚙️ Ajustes</Link>
            {esSuperadmin && (
              <Link href="/superadmin" className="text-purple-700 hover:text-purple-900 font-medium">
                👑 Superadmin
              </Link>
            )}
          </div>
          <div className="flex items-center gap-3">
            {!esSuperadmin && nombreRest && (
              <span
                className="max-w-[170px] truncate text-xs font-bold text-gray-600"
                title={nombreRest}
              >
                🏪 {nombreRest}
              </span>
            )}
            {esSuperadmin && (
              <select
                value={restaurantes.some((r) => r.id === rid) ? rid : ""}
                onChange={(e) => {
                  if (!e.target.value) return;
                  fijarRestaurante(e.target.value);
                  router.push(`/admin/pedidos?r=${encodeURIComponent(e.target.value)}`);
                }}
                title="Restaurante que estás administrando"
                className="max-w-[190px] px-2 py-1.5 border-2 border-purple-200 rounded-lg text-xs font-bold bg-white"
                style={{ color: "#1f2937" }}
              >
                {!restaurantes.some((r) => r.id === rid) && (
                  <option value="">Elige restaurante…</option>
                )}
                {restaurantes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.nombre}
                    {r.activo === false ? " (inactivo)" : ""}
                  </option>
                ))}
              </select>
            )}
            <div className="relative">
              <button
                onClick={() => setBellAbierto((v) => !v)}
                className="relative text-xl px-2 py-1 rounded-lg hover:bg-gray-100"
                title="Notificaciones"
              >
                🔔
                {avisos.filter((a) => !a.leido).length > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 bg-amber-800 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] px-1 flex items-center justify-center">
                    {avisos.filter((a) => !a.leido).length}
                  </span>
                )}
              </button>
              {bellAbierto && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setBellAbierto(false)}></div>
                  <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl shadow-2xl border border-gray-100 z-20 max-h-96 overflow-y-auto">
                    <div className="p-3 border-b border-gray-100 flex justify-between items-center sticky top-0 bg-white">
                      <b className="text-sm text-gray-800">Notificaciones</b>
                      <button
                        onClick={() => setAvisos((prev) => prev.map((a) => ({ ...a, leido: true })))}
                        className="text-xs text-amber-800 font-bold"
                      >
                        Marcar leídas
                      </button>
                    </div>
                    {avisos.length === 0 ? (
                      <p className="text-gray-400 text-sm text-center py-6">
                        Sin notificaciones aún
                      </p>
                    ) : (
                      avisos.map((a) => (
                        <div
                          key={a.id}
                          className={`p-3 border-b border-gray-50 text-sm ${a.leido ? "opacity-60" : "bg-amber-50/50"}`}
                        >
                          <div className="flex justify-between gap-2">
                            <b className="text-gray-800">{a.titulo}</b>
                            <span className="text-gray-400 text-xs whitespace-nowrap">
                              {a.hora.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}
                            </span>
                          </div>
                          <p className="text-gray-600 mt-0.5">{a.cuerpo}</p>
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
            <button
              onClick={handleLogout}
              className="text-amber-800 hover:text-amber-900 font-medium"
            >
              Cerrar sesión
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-4">
        {loading ? (
          <div className="text-center py-12">
            <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-amber-600 mx-auto"></div>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
            {ESTADOS.map((estado) => {
              const pedidosEstado =
                estado === "ENTREGADO"
                  ? entregadosSemana
                  : pedidos.filter((p) => p.estado === estado);
              return (
                <div key={estado} className={`rounded-xl p-4 border ${ESTADO_COLORS[estado]}`}>
                  <div className="flex items-center gap-2 mb-4">
                    <div className={`w-3 h-3 rounded-full ${ESTADO_BG[estado]}`}></div>
                    <h2 className={`font-bold ${ESTADO_TEXT_COLORS[estado]}`}>
                      {estado}
                    </h2>
                    <span className="ml-auto bg-white/80 px-2 py-0.5 rounded-full text-sm font-bold">
                      {pedidosEstado.length}
                    </span>
                  </div>
                  {estado === "ENTREGADO" && (
                    <button
                      onClick={() => setHistorialAbierto(true)}
                      className="w-full mb-3 text-xs font-bold text-gray-500 bg-white/80 border border-gray-200 rounded-lg py-1.5 hover:bg-white hover:text-gray-700"
                    >
                      📚 Historial semanal ({entregadosPrevios.length} de semanas anteriores)
                    </button>
                  )}
                  <div className="space-y-3">
                    {pedidosEstado.length === 0 ? (
                      <p className="text-sm text-gray-400 italic text-center py-4">Sin pedidos</p>
                    ) : estado === "ENTREGADO" ? (
                      (() => {
                        const porFecha = new Map<string, Pedido[]>();
                        const ordenados = [...pedidosEstado].sort(
                          (a, b) => b.fechaCreacion.getTime() - a.fechaCreacion.getTime()
                        );
                        const hoyClave = new Date().toDateString();
                        ordenados.forEach((p) => {
                          const clave = p.fechaCreacion.toDateString();
                          if (!porFecha.has(clave)) porFecha.set(clave, []);
                          porFecha.get(clave)!.push(p);
                        });
                        return Array.from(porFecha.entries()).map(([clave, lista]) => {
                          const esHoy = clave === hoyClave;
                          const abierta = esHoy || fechasAbiertas.has(clave);
                          const fechaLabel = lista[0].fechaCreacion.toLocaleDateString("es-MX", {
                            weekday: "long",
                            day: "numeric",
                            month: "long",
                          });
                          const totalFecha = lista.reduce((s, p) => s + p.total, 0);
                          const alternar = () => {
                            if (esHoy) return;
                            setFechasAbiertas((prev) => {
                              const next = new Set(prev);
                              if (next.has(clave)) next.delete(clave);
                              else next.add(clave);
                              return next;
                            });
                          };
                          return (
                            <div key={clave}>
                              <button
                                onClick={alternar}
                                className={`w-full text-left text-xs font-bold uppercase py-1.5 px-2 rounded flex items-center gap-2 ${
                                  esHoy
                                    ? "bg-gray-100 text-gray-700 cursor-default"
                                    : "bg-white/70 text-gray-500 hover:bg-white hover:text-gray-700"
                                }`}
                              >
                                <span className={`inline-block transition-transform ${abierta ? "rotate-180" : ""}`}>
                                  ▼
                                </span>
                                <span className="flex-1">
                                  📅 {fechaLabel}
                                  <span className="text-gray-400 font-normal normal-case ml-1">
                                    · {lista.length} pedido{lista.length !== 1 ? "s" : ""} · ${totalFecha.toFixed(2)}
                                  </span>
                                </span>
                              </button>
                              {abierta && (
                                <div className="space-y-3 mt-2">
                                  {lista.map((pedido) => (
                                    <div key={pedido.id} className="bg-white rounded-xl p-4 shadow-sm border border-gray-100">
                                      <div className="flex justify-between items-start mb-1">
                                        <span className="font-bold text-lg text-gray-800">#{pedido.numeroPedido}</span>
                                        <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
                                          {pedido.tipo === "MESA" ? `Mesa ${pedido.mesaNumero}` : pedido.tipo === "PARA_LLEVAR" ? "🛍️ Recoger" : "🏠 Domicilio"}
                                        </span>
                                      </div>
                                      {pedido.infoCliente && (
                                        <p className="text-xs text-gray-500 mb-2">
                                          {pedido.infoCliente.nombre} · {pedido.infoCliente.telefono}
                                        </p>
                                      )}
                                      {pedido.infoCliente?.referencia && (
                                        <p className="text-xs font-bold text-gray-600 mb-2">
                                          📍 {pedido.infoCliente.referencia}
                                        </p>
                                      )}
                                      <div className="text-sm space-y-1 mb-3">
                                        {pedido.detalles.map((detalle, idx) => (
                                          <div key={idx} className="flex justify-between text-gray-600">
                                            <span>{detalle.cantidad}x {detalle.nombre}</span>
                                          </div>
                                        ))}
                                      </div>
                                      <div className="flex justify-between items-center pt-2 border-t border-gray-100">
                                        <span className="font-bold text-amber-800">${pedido.total.toFixed(2)}</span>
                                        <button
                                          onClick={() => {
                                            setMensajes([]);
                                            setChatPedido(pedido);
                                          }}
                                          className="relative bg-gray-100 text-gray-600 px-3 py-1.5 rounded-lg text-sm font-bold hover:bg-gray-200"
                                        >
                                          💬 Chat
                                          {(pedido.chatNoLeidoAdmin || 0) > 0 && (
                                            <span className="absolute -top-1.5 -right-1.5 bg-amber-800 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] px-1 flex items-center justify-center shadow">
                                              {pedido.chatNoLeidoAdmin}
                                            </span>
                                          )}
                                        </button>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        });
                      })()
                    ) : (
                      pedidosEstado.map((pedido) => (
                        <div key={pedido.id} className="bg-white rounded-xl p-4 shadow-sm border border-gray-100">
                          <div className="flex justify-between items-start mb-1">
                            <span className="font-bold text-lg text-gray-800">#{pedido.numeroPedido}</span>
                            <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">
                              {pedido.tipo === "MESA" ? `Mesa ${pedido.mesaNumero}` : pedido.tipo === "PARA_LLEVAR" ? "🛍️ Recoger" : "🏠 Domicilio"}
                            </span>
                          </div>
                          {pedido.infoCliente && (
                            <p className="text-xs text-gray-500 mb-2">
                              {pedido.infoCliente.nombre} · {pedido.infoCliente.telefono}
                              {pedido.infoCliente.direccion && ` · ${pedido.infoCliente.direccion}`}
                              {pedido.infoCliente.hora && ` · ${pedido.infoCliente.hora}`}
                            </p>
                          )}
                          {pedido.infoCliente?.referencia && (
                            <p className="text-xs font-bold text-gray-600 mb-2">
                              📍 {pedido.infoCliente.referencia}
                            </p>
                          )}
                          {pedido.repartidorNombre && (
                            <p className="text-xs font-bold text-purple-700 mb-2">
                              🛵 Repartidor: {pedido.repartidorNombre}
                            </p>
                          )}
                          <div className="text-sm space-y-1 mb-3">
                            {pedido.detalles.map((detalle, idx) => (
                              <div key={idx} className="flex justify-between text-gray-600">
                                <span>{detalle.cantidad}x {detalle.nombre}</span>
                              </div>
                            ))}
                          </div>
                          <div className="flex flex-wrap justify-between items-center gap-2 pt-2 border-t border-gray-100">
                            <span className="font-bold text-amber-800 shrink-0">
                              ${pedido.total.toFixed(2)}
                            </span>
                            <div className="flex flex-wrap justify-end gap-2 min-w-0 flex-1">
                              <button
                                onClick={() => {
                                  setMensajes([]);
                                  setChatPedido(pedido);
                                }}
                                className="relative bg-gray-100 text-gray-600 px-3 py-1.5 rounded-lg text-sm font-bold hover:bg-gray-200 shrink-0"
                                title="Chat con el cliente"
                              >
                                💬 Chat
                                {(pedido.chatNoLeidoAdmin || 0) > 0 && (
                                  <span className="absolute -top-1.5 -right-1.5 bg-amber-800 text-white text-[10px] font-bold rounded-full min-w-[18px] h-[18px] px-1 flex items-center justify-center shadow">
                                    {pedido.chatNoLeidoAdmin}
                                  </span>
                                )}
                              </button>
                              {(() => {
                                const sig = siguienteEstadoAdmin(pedido.tipo, pedido.estado);
                                const esperandoRepartidor =
                                  pedido.tipo === "DOMICILIO" &&
                                  (pedido.estado === "PREPARANDO" ||
                                    pedido.estado === "LISTO") &&
                                  !pedido.repartidorId;
                                if (sig && !esperandoRepartidor) {
                                  return (
                                    <button
                                      onClick={() => cambiarEstado(pedido, sig)}
                                      className="bg-amber-800 text-white px-3 py-1.5 rounded-lg text-xs sm:text-sm font-bold hover:bg-amber-900 transition shadow min-w-0 truncate max-w-full"
                                    >
                                      {sig}
                                    </button>
                                  );
                                }
                                if (esperandoRepartidor) {
                                  return (
                                    <span
                                      className="text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-1.5 rounded-lg text-center leading-tight whitespace-normal break-words max-w-[8.5rem]"
                                      title="El pedido sigue en preparación hasta que un repartidor lo acepte"
                                    >
                                      🛵 Preparando
                                    </span>
                                  );
                                }
                                if (
                                  pedido.tipo === "DOMICILIO" &&
                                  pedido.estado === "LISTO" &&
                                  pedido.repartidorId
                                ) {
                                  return (
                                    <span className="text-xs font-bold text-purple-700 bg-purple-50 border border-purple-200 px-2 py-1.5 rounded-lg text-center leading-tight whitespace-normal break-words max-w-[8.5rem]">
                                      🛵 Repartidor asignado
                                    </span>
                                  );
                                }
                                return null;
                              })()}
                            </div>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {chatPedido && (
        <div
          className="fixed inset-0 bg-black/40 z-20 flex items-end sm:items-center justify-center p-4"
          onClick={() => setChatPedido(null)}
        >
          <div
            className="bg-white rounded-2xl w-full max-w-md max-h-[80vh] flex flex-col shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center p-4 border-b">
              <div>
                <h3 className="font-bold text-gray-800">
                  💬 Chat · Pedido #{chatPedido.numeroPedido}
                </h3>
                <p className="text-xs text-gray-500">
                  {chatPedido.infoCliente?.nombre || chatPedido.clienteEmail || "Cliente"}
                </p>
              </div>
              <button
                onClick={() => setChatPedido(null)}
                className="text-gray-400 hover:text-gray-600 text-xl font-bold"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-2">
              {mensajes.length === 0 && (
                <p className="text-gray-400 text-sm text-center py-4">
                  Aún no hay mensajes. Escríbele al cliente si necesitas información.
                </p>
              )}
              {mensajes.map((m) => (
                <div
                  key={m.id}
                  className={`flex ${m.emisor === "admin" ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[80%] px-3 py-2 rounded-xl text-sm ${
                      m.emisor === "admin"
                        ? "bg-amber-600 text-white"
                        : "bg-gray-100 text-gray-800"
                    }`}
                  >
                    <p>{m.texto}</p>
                    <p className={`text-[10px] mt-1 ${m.emisor === "admin" ? "text-amber-100" : "text-gray-400"}`}>
                      {m.nombre}
                      {m.fechaCreacion &&
                        ` · ${m.fechaCreacion.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}`}
                    </p>
                  </div>
                </div>
              ))}
            </div>
            <form onSubmit={enviarMensaje} className="p-3 border-t flex gap-2">
              <input
                type="text"
                value={textoMsg}
                onChange={(e) => setTextoMsg(e.target.value)}
                placeholder="Responder al cliente..."
                className="flex-1 px-3 py-2 border-2 border-gray-200 rounded-xl text-sm outline-none"
                style={{ color: "#1f2937" }}
              />
              <button
                type="submit"
                disabled={enviandoMsg || !textoMsg.trim()}
                className="bg-amber-800 text-white px-4 py-2 rounded-xl text-sm font-bold disabled:opacity-50"
              >
                Enviar
              </button>
            </form>
          </div>
        </div>
      )}

      {historialAbierto && (
        <div
          className="fixed inset-0 bg-black/40 z-30 flex items-end sm:items-center justify-center p-4"
          onClick={() => setHistorialAbierto(false)}
        >
          <div
            className="bg-white rounded-2xl w-full max-w-lg max-h-[85vh] flex flex-col shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-between items-center p-4 border-b">
              <div>
                <h3 className="font-bold text-gray-800">📚 Historial de pedidos entregados</h3>
                <p className="text-xs text-gray-500">Semanas anteriores (domingo a sábado)</p>
              </div>
              <button
                onClick={() => setHistorialAbierto(false)}
                className="text-gray-400 hover:text-gray-600 text-xl font-bold"
              >
                ✕
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {semanasPrevias.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-6">
                  Aún no hay semanas anteriores con pedidos entregados
                </p>
              ) : (
                semanasPrevias.map(([k, lista]) => (
                  <div key={k} className="border border-gray-200 rounded-xl overflow-hidden">
                    <button
                      onClick={() => setSemanaSel((s) => (s === k ? null : k))}
                      className="w-full flex justify-between items-center gap-2 p-3 bg-gray-50 hover:bg-gray-100 text-left"
                    >
                      <span className="text-sm font-bold text-gray-700">
                        📅 {etiquetaSemana(new Date(k))}
                      </span>
                      <span className="text-xs font-bold text-gray-500 whitespace-nowrap">
                        {lista.length} ped · ${lista.reduce((s, p) => s + p.total, 0).toFixed(2)}{" "}
                        {semanaSel === k ? "▾" : "▸"}
                      </span>
                    </button>
                    {semanaSel === k && (
                      <div className="p-3 space-y-3 bg-white border-t border-gray-100">
                        {(() => {
                          const porFecha = new Map<string, Pedido[]>();
                          [...lista]
                            .sort((a, b) => b.fechaCreacion.getTime() - a.fechaCreacion.getTime())
                            .forEach((p) => {
                              const clave = p.fechaCreacion.toLocaleDateString("es-MX", {
                                weekday: "long",
                                day: "numeric",
                                month: "long",
                              });
                              if (!porFecha.has(clave)) porFecha.set(clave, []);
                              porFecha.get(clave)!.push(p);
                            });
                          return Array.from(porFecha.entries()).map(([fecha, pedidosDia]) => (
                            <div key={fecha}>
                              <p className="text-xs font-bold text-gray-500 uppercase">
                                📅 {fecha} · {pedidosDia.length} ped · $
                                {pedidosDia.reduce((s, p) => s + p.total, 0).toFixed(2)}
                              </p>
                              <div className="space-y-2 mt-1">
                                {pedidosDia.map((pedido) => (
                                  <div
                                    key={pedido.id}
                                    className="bg-gray-50 rounded-lg p-3 text-sm border border-gray-100"
                                  >
                                    <div className="flex justify-between font-bold text-gray-800">
                                      <span>#{pedido.numeroPedido}</span>
                                      <span className="text-amber-800">
                                        ${pedido.total.toFixed(2)}
                                      </span>
                                    </div>
                                    <p className="text-xs text-gray-500">
                                      {pedido.infoCliente?.nombre ||
                                        pedido.clienteEmail ||
                                        "Cliente"}{" "}
                                      ·{" "}
                                      {pedido.fechaCreacion.toLocaleTimeString("es-MX", {
                                        hour: "2-digit",
                                        minute: "2-digit",
                                      })}{" "}
                                      ·{" "}
                                      {pedido.tipo === "MESA"
                                        ? `Mesa ${pedido.mesaNumero}`
                                        : pedido.tipo === "PARA_LLEVAR"
                                        ? "🛍️ Recoger"
                                        : "🏠 Domicilio"}
                                    </p>
                                    <p className="text-xs text-gray-600">
                                      {pedido.detalles
                                        .map((d) => `${d.cantidad}x ${d.nombre}`)
                                        .join(", ")}
                                    </p>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ));
                        })()}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
