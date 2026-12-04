import "./polyfill.js";
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route } from "react-router-dom";
import "./styles.css";
import { WalletProvider } from "./lib/wallet.jsx";
import { DataProvider } from "./lib/store.jsx";
import { TopBar, Footer, Toasts } from "./components/Shell.jsx";
import { RiskPage } from "./components/Risk.jsx";
import { Skel } from "./components/Bits.jsx";

const Protect = lazy(() => import("./pages/Protect.jsx"));
const Market = lazy(() => import("./pages/Market.jsx"));
const Portfolio = lazy(() => import("./pages/Portfolio.jsx"));
const Settlement = lazy(() => import("./pages/Settlement.jsx"));
const Earn = lazy(() => import("./pages/Earn.jsx"));
const Vault = lazy(() => import("./pages/Vault.jsx"));
const HedgePlanner = lazy(() => import("./pages/HedgePlanner.jsx"));
const Admin = lazy(() => import("./pages/Admin.jsx"));

function App() {
  return (
    <WalletProvider>
      <DataProvider>
        <BrowserRouter>
          <TopBar />
          <Suspense fallback={<main className="page"><Skel h={300} /></main>}>
            <Routes>
              <Route path="/" element={<Protect />} />
              <Route path="/market/:asset" element={<Market />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/settlement/:series" element={<Settlement />} />
              <Route path="/earn" element={<Earn />} />
              <Route path="/vault" element={<Vault />} />
              <Route path="/hedge" element={<HedgePlanner />} />
              <Route path="/admin" element={<Admin />} />
              <Route path="/risk" element={<RiskPage />} />
              <Route path="*" element={<Protect />} />
            </Routes>
          </Suspense>
          <Footer />
          <Toasts />
        </BrowserRouter>
      </DataProvider>
    </WalletProvider>
  );
}

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>
);
