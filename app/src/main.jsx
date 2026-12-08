import "./polyfill.js";
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import "./styles.css";
import { WalletProvider } from "./lib/wallet.jsx";
import { DataProvider } from "./lib/store.jsx";
import { TopBar, Footer, Toasts } from "./components/Shell.jsx";
import { RiskPage } from "./components/Risk.jsx";
import { Skel } from "./components/Bits.jsx";

const Home = lazy(() => import("./pages/Home.jsx"));
const Market = lazy(() => import("./pages/Market.jsx"));
const Portfolio = lazy(() => import("./pages/Portfolio.jsx"));
const Settlement = lazy(() => import("./pages/Settlement.jsx"));
const Vault = lazy(() => import("./pages/Vault.jsx"));
const Markets = lazy(() => import("./pages/Markets.jsx"));
const Admin = lazy(() => import("./pages/Admin.jsx"));

function App() {
  return (
    <WalletProvider>
      <DataProvider>
        <BrowserRouter>
          <TopBar />
          <Suspense fallback={<main className="page"><Skel h={300} /></main>}>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/markets" element={<Markets />} />
              <Route path="/protect" element={<Navigate to="/markets" replace />} />
              <Route path="/market/:asset" element={<Market />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/settlement/:series" element={<Settlement />} />
              <Route path="/earn" element={<Navigate to="/markets" replace />} />
              <Route path="/vault" element={<Vault />} />
              <Route path="/hedge" element={<Navigate to="/portfolio#hedge" replace />} />
              <Route path="/admin" element={<Admin />} />
              <Route path="/risk" element={<RiskPage />} />
              <Route path="*" element={<Home />} />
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
