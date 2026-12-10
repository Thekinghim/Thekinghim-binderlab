import { V2PageSkeleton } from "@/components/v2/skeleton";

/**
 * Medan Försäljning hämtas (också startsidan i Enkel vy): rubriken, periodvalet och korten
 * som skeleton direkt vid trycket, i stället för att den förra sidan står kvar.
 */
export default function ForsaljningLoading() {
  return <V2PageSkeleton label="Laddar försäljning" period main={[5, 6]} />;
}
