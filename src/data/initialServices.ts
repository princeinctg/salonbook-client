export const INITIAL_SERVICES = [
  {
    serviceName: "Signature Master Haircut & Styling",
    category: "Haircut & Styling",
    description: "Personalized scissor cut, luxury scalp cleanse, invigorating massage, and finished styling with artisanal pomade.",
    price: 65,
    duration: 45,
    image: "https://images.unsplash.com/photo-1503951914875-452162b0f3f1?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Precision Beard Sculpting & Hot Towel",
    category: "Haircut & Styling",
    description: "Crisp straight-razor detailing, botanical pre-shave oil, organic hot towel compress, and soothing balm treatment.",
    price: 45,
    duration: 35,
    image: "https://images.unsplash.com/photo-1621605815971-fbc98d665033?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Full Dimension Balayage & Glaze",
    category: "Hair Coloring",
    description: "Custom hand-painted highlights tailored to enhance facial geometry, completed with nourishing bond gloss.",
    price: 180,
    duration: 120,
    image: "https://images.unsplash.com/photo-1560869713-7d0a29430803?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Deep Keratin Restoration Therapy",
    category: "Hair Treatment",
    description: "Intense moisture infusion with micro-keratin molecules, revitalizing damaged follicles and providing lasting silkiness.",
    price: 130,
    duration: 75,
    image: "https://images.unsplash.com/photo-1522337360788-8b13dee7a37e?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Revitalizing Hydrafacial & Glow Peel",
    category: "Facial & Skincare",
    description: "Deep ultrasonic pore cleansing, lactic peptide exfoliation, antioxidant infusion, and LED collagen stimulation.",
    price: 110,
    duration: 60,
    image: "https://images.unsplash.com/photo-1570172619644-dfd03ed5d881?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Bridal & Red-Carpet Glamour Makeup",
    category: "Makeup",
    description: "HD long-lasting couture makeup tailored to studio lighting, featuring mink lashes and airbrush foundation.",
    price: 150,
    duration: 90,
    image: "https://images.unsplash.com/photo-1487412720507-e7ab37603c6f?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Deluxe Gel Manicure & Botanical Spa",
    category: "Manicure & Pedicure",
    description: "Exfoliating rose-quartz scrub, cuticle treatment, organic shea butter massage, and LED chip-resistant gel finish.",
    price: 55,
    duration: 50,
    image: "https://images.unsplash.com/photo-1604654894610-df63bc536371?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
  {
    serviceName: "Aromatherapy Full Body Warm Stone Massage",
    category: "Spa & Massage",
    description: "Volcanic basalt stones combined with lavender and bergamot essential oils to melt muscular tension and restore tranquility.",
    price: 125,
    duration: 60,
    image: "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?auto=format&fit=crop&w=800&q=80",
    status: "active",
  },
];

const STATIC_SERVICE_PREFIX = "item";

/**
 * Returns a stable, deterministic key for one of the bundled fallback services.
 *
 * The static list is used whenever the API is unreachable, so these keys must be
 * derived from the service identity (name) rather than from the index of a
 * filtered/sorted list. Using the filtered index previously produced links that
 * pointed at the wrong fallback service after filtering or sorting.
 */
export function getStaticServiceKey(
  service: { serviceName?: string } | null | undefined
): string | null {
  if (!service?.serviceName) return null;
  const index = INITIAL_SERVICES.findIndex(
    (item) => item.serviceName === service.serviceName
  );
  return index >= 0 ? `${STATIC_SERVICE_PREFIX}-${index}` : null;
}

/**
 * Resolves a route id such as `item-3` (or the legacy `featured-3`) back to the
 * matching bundled service. Returns `undefined` for real database ids so the
 * details page can fetch them from the API.
 */
export function getStaticServiceById(
  id: string | string[] | null | undefined
): (typeof INITIAL_SERVICES)[number] | undefined {
  const key = Array.isArray(id) ? id[0] : id;
  if (!key) return undefined;
  const match = /^(?:item|featured)-(\d+)$/.exec(key);
  if (!match) return undefined;
  return INITIAL_SERVICES[Number(match[1])];
}
