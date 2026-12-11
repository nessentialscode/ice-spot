import Hero from "@/components/home/Hero";
import FlavoursShowcase from "@/components/home/FlavoursShowcase";
import AboutSection from "@/components/home/AboutSection";
import ReviewsSection from "@/components/home/ReviewsSection";
import Link from "next/link";
import ContactSection from "@/components/home/ContactSection";

export default function HomePage() {
  return (
    <>
      <Hero />
      <FlavoursShowcase />
      <AboutSection />
      <ReviewsSection />
      <section id="branches" className="branches-section" aria-labelledby="home-flagship-title">
        <div className="branches-container">
          <div className="flagship-branch-card home-flagship-card">
            <div className="flagship-info">
              <span className="flagship-badge">Flagship &amp; Factory</span>
              <h2 id="home-flagship-title">Ice Spot Varavoor Factory</h2>
              <p className="flagship-address">Varavoor, Wadakkanchery, Thrissur, Kerala</p>
            </div>
            <Link href="/locations#find-branches" className="btn-directions">
              Find Your Nearest Ice Spot <span aria-hidden="true">→</span>
            </Link>
          </div>
        </div>
      </section>
      <ContactSection />
    </>
  );
}
